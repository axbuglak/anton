import type { Clock, Notification, ScopedSyncCursors } from "@anton/domain";
import { createIntegration, createToolSet, IntegrationError } from "@anton/tool-registry";
import type {
  Integration,
  IntegrationBehavior,
  IntegrationEventBus,
  IntegrationHealthBody,
  IntegrationLogger,
} from "@anton/tool-registry";
import { TelegramApiError, createBotApi } from "./bot-api.js";
import type { BotApi } from "./bot-api.js";
import { deriveKeys } from "./callback-data.js";
import { createPoller, integrationCodeFor } from "./poller.js";
import type { PollerCounters, PollerHealth } from "./poller.js";
import { createTelegramService } from "./service.js";
import type { TelegramService } from "./service.js";
import {
  CONVERSATION_CURSOR,
  RUN_CURSOR,
  TELEGRAM_INTEGRATION_ID,
  TELEGRAM_UPDATE_EVENT_TYPE,
  UPDATES_CURSOR,
  telegramConfigSchema,
} from "./types.js";
import type {
  Sleep,
  TelegramApprovalPort,
  TelegramAudit,
  TelegramChatPort,
  TelegramEffectGuard,
  TelegramEventSink,
  TelegramLog,
  TelegramOutbox,
} from "./types.js";
import { parsedUpdateSchema, toInboundUpdate } from "./updates.js";

export interface TelegramIntegrationDeps {
  /** The raw config (token and the two allowlists). Validated here; a bad one names fields only. */
  readonly config: unknown;
  readonly clock: Clock;
  readonly cursors?: ScopedSyncCursors;
  readonly events?: IntegrationEventBus;
  readonly logger?: IntegrationLogger;
  readonly operationTimeoutMs?: number;
  readonly log: TelegramLog;
  readonly sink: TelegramEventSink;
  readonly audit: TelegramAudit;
  readonly chat: TelegramChatPort;
  readonly approvals: TelegramApprovalPort;
  /** Durable delivery queue (the job queue in the server). */
  readonly outbox: TelegramOutbox;
  readonly guard: TelegramEffectGuard;
  readonly redact: (text: string) => string;
  /** A test seam; the default is the Bot API over the global `fetch`. */
  readonly api?: BotApi;
  readonly fetch?: typeof fetch;
  readonly sleep?: Sleep;
  readonly pollTimeoutSeconds?: number;
  /** Receives the service once built, so the server can wire the job handler and the channel. */
  readonly onService?: (service: TelegramService) => void;
}

export const realSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

export interface TelegramIntegrationHandle {
  readonly integration: Integration;
  /** The wired service (jobs handler and notification channel use it). Undefined before build. */
  service(): TelegramService;
}

/**
 * The Telegram integration (P7-07, ADR-0057), built on the P7-06 contract. Long polling over the
 * Bot API with the global `fetch`; only the allowlisted owner in a private chat is processed.
 * Start opens the poll loop, stop aborts it and drops queued outbound work (the delivery handler
 * checks `isActive`). All data (the offset, the conversation id) stays in `sync_cursors`.
 */
export function createTelegramIntegration(
  deps: TelegramIntegrationDeps,
): TelegramIntegrationHandle {
  let service: TelegramService | undefined;
  const integration = createIntegration({
    id: TELEGRAM_INTEGRATION_ID,
    displayName: "Telegram",
    configSchema: telegramConfigSchema,
    config: deps.config,
    clock: deps.clock,
    ...(deps.cursors === undefined ? {} : { cursors: deps.cursors }),
    ...(deps.events === undefined ? {} : { events: deps.events }),
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    ...(deps.operationTimeoutMs === undefined
      ? {}
      : { operationTimeoutMs: deps.operationTimeoutMs }),
    build: (config, context): IntegrationBehavior => {
      const api =
        deps.api ??
        createBotApi({
          token: config.botToken,
          ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        });
      const keys = deriveKeys(config.botToken);
      const sleep = deps.sleep ?? realSleep;
      const allow = {
        userIds: new Set(config.allowedUserIds),
        chatIds: new Set(config.allowedChatIds),
      };
      // A private chat has the id of its user: only those pairs can ever be written to.
      const ownerChatIds = config.allowedUserIds.filter((id) => allow.chatIds.has(id));
      let running = false;
      let everStarted = false;
      let controller: AbortController | undefined;
      let loop: Promise<void> | undefined;
      let unsubscribe: (() => void) | undefined;
      let health: PollerHealth = { state: "stopped", code: null, failures: 0 };
      const counters: PollerCounters = { rejected: 0, replayed: 0, malformed: 0, handed: 0 };

      const built = createTelegramService({
        cursors: context.cursors,
        chat: deps.chat,
        approvals: deps.approvals,
        outbox: deps.outbox,
        guard: deps.guard,
        api,
        keys,
        ownerChatIds,
        allowedChatIds: new Set(ownerChatIds),
        sleep,
        log: deps.log,
        redact: deps.redact,
        isActive: () => running,
        nowMs: () => deps.clock.now().getTime(),
        hasStarted: () => everStarted,
      });
      service = built;
      deps.onService?.(built);

      const poller = createPoller({
        api,
        cursors: context.cursors,
        allow,
        sink: deps.sink,
        audit: deps.audit,
        senderKey: keys.senderKey,
        clock: deps.clock,
        sleep,
        log: deps.log,
        counters,
        ...(deps.pollTimeoutSeconds === undefined
          ? {}
          : { pollTimeoutSeconds: deps.pollTimeoutSeconds }),
        onHealth: (next) => {
          health = next;
        },
      });

      return {
        tools: createToolSet([]),
        permissions: [],
        cursors: [UPDATES_CURSOR, CONVERSATION_CURSOR, RUN_CURSOR],
        // The subscription is managed below, in start and stop, so that it exists BEFORE the first
        // dispatch and outlives the last one. The factory binds subscriptions after `start`
        // returns, and a dispatch to nobody would still mark the update as seen (ADR-0052).
        subscriptions: [],
        start: () => {
          if (running) return;
          running = true;
          everStarted = true;
          controller = new AbortController();
          unsubscribe = deps.events?.subscribe(TELEGRAM_UPDATE_EVENT_TYPE, (event) => {
            const parsed = parsedUpdateSchema.safeParse(event.payload);
            if (!parsed.success || parsed.data.kind === "other") return;
            const inbound = toInboundUpdate(parsed.data);
            if (inbound !== undefined) built.handleInbound(inbound);
          });
          built.resumeObservation();
          loop = poller.run(controller.signal);
        },
        stop: async () => {
          running = false;
          built.stopObservation();
          controller?.abort();
          // The loop first (an in-flight dispatch finishes), the subscription last.
          await loop;
          unsubscribe?.();
          unsubscribe = undefined;
          loop = undefined;
          controller = undefined;
          health = { state: "stopped", code: null, failures: 0 };
        },
        health: (): IntegrationHealthBody => {
          const detail = {
            state: health.state,
            circuit: null,
            inFlightCalls: null,
            failedAttempts: health.failures,
          };
          if (health.state === "auth_failed") {
            return { status: "error", errorCode: "auth_failed", detail };
          }
          if (health.state === "backoff") {
            return { status: "degraded", errorCode: health.code, detail };
          }
          return { status: "ok", errorCode: null, detail };
        },
        probe: async () => {
          try {
            await api.getMe();
          } catch (error) {
            // The closed code only: a fetch error can quote the URL, which holds the token.
            throw new IntegrationError(
              integrationCodeFor(error instanceof TelegramApiError ? error : undefined),
            );
          }
        },
      };
    },
  });
  return {
    integration,
    service: () => {
      if (service === undefined) throw new Error("TelegramServiceNotBuilt");
      return service;
    },
  };
}

/**
 * Telegram as a notification channel (P7-05, ADR-0054): interruptive, so quiet hours, the rate
 * limit and the collapse of repeats apply first. Fixed phrases and the notification id only.
 * `approval_needed` is skipped: an approval of the bot's own conversation arrives with buttons
 * (a richer message), the others are decided in the web app and reach the owner by push.
 */
export function createTelegramChannel(getService: () => TelegramService | undefined): {
  readonly id: string;
  readonly interruptive: boolean;
  deliver(notification: Notification, change: "created" | "updated"): void;
} {
  return {
    id: "telegram",
    interruptive: true,
    deliver: (notification, change) => {
      // A collapsed repeat stays in the in-app list: it is not sent twice.
      if (change !== "created" || notification.kind === "approval_needed") return;
      getService()?.notify(notification.kind, notification.id);
    },
  };
}
