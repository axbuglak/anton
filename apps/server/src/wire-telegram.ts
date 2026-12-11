import type { SqliteDatabase } from "@anton/database";
import { createSqliteSyncCursorStore } from "@anton/database";
import { integrationResourceId, scopeSyncCursors } from "@anton/domain";
import type {
  AntonEvent,
  AuditSink,
  ChatRepositories,
  Clock,
  EventBus,
  JsonValue,
} from "@anton/domain";
import {
  TELEGRAM_DELIVER_JOB_TYPE,
  TELEGRAM_INTEGRATION_ID,
  TELEGRAM_MAX_DELIVERY_ATTEMPTS,
  TELEGRAM_UPDATE_EVENT_TYPE,
  TelegramDeliveryError,
  createTelegramChannel,
  createTelegramIntegration,
  outboundJobSchema,
  parsedUpdateSchema,
} from "@anton/integration-telegram";
import type {
  AnswerResult,
  OutboundJob,
  TelegramApprovalPort,
  TelegramChatPort,
  TelegramEffectGuard,
  TelegramService,
} from "@anton/integration-telegram";
import {
  PermanentError,
  TransientError,
  defineEvent,
  effectKey,
  type EffectGuard,
  type EventDefinition,
  type EventDispatcher,
  type JobHandler,
  type JobHandlerRegistry,
  type JobQueue,
  type NotificationChannel,
} from "@anton/jobs";
import { isTerminalEvent } from "@anton/shared";
import type { Integration, IntegrationEventBus } from "@anton/tool-registry";
import type { ApprovalQueries } from "./approval/approval-queries.js";
import { isSummaryFullyShown } from "./approval/summaries.js";
import type { ApprovalUseCases } from "./approval/decide-approval.js";
import type { ChatService } from "./application/chat-service.js";
import { SendMessageError } from "./application/chat-errors.js";
import type { TelegramEnvConfig } from "./config/app-config.js";
import type { Logger } from "./logging/logger.js";

/** The event this integration adds to the dispatcher. External: the dispatcher dedupes by id. */
export const TELEGRAM_EVENT_DEFINITIONS: readonly EventDefinition[] = [
  defineEvent({
    type: TELEGRAM_UPDATE_EVENT_TYPE,
    category: "external",
    payload: parsedUpdateSchema,
  }),
];

export interface TelegramWiringParts {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly audit: AuditSink;
  readonly config: TelegramEnvConfig | undefined;
  readonly redact: (text: string) => string;
  readonly integrationLogger: {
    warn(
      fields: { integrationId: string; operation: string; errorClass: string; code: string },
      message: string,
    ): void;
  };
  /** Test seam: a fake Bot API fetch. The real one is the global `fetch`. */
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly pollTimeoutSeconds?: number;
}

export interface TelegramRuntime {
  readonly chat: ChatService | undefined;
  readonly repositories: ChatRepositories;
  readonly bus: EventBus;
  readonly approvals: Pick<ApprovalQueries, "detail" | "isReviewable"> | undefined;
  readonly approvalUseCases: ApprovalUseCases | undefined;
  readonly queue: JobQueue;
  readonly handlers: JobHandlerRegistry;
  readonly events: EventDispatcher;
  readonly guard: EffectGuard;
  readonly toolName: (toolId: string) => string | undefined;
}

export interface TelegramStack {
  /** Absent without a token and both allowlists: nothing is registered, nothing polls. */
  readonly integration: Integration | undefined;
  /** For the notification service (built before the queue exists). */
  readonly channel: NotificationChannel | undefined;
  /** Tells the bot that a run paused for an approval (ids only). */
  onApprovalRequired(approvalId: string): void;
  /** Connects the integration to the running services. Called once the queue and chat exist. */
  attach(runtime: TelegramRuntime): void;
}

const ANSWER_TEXT_LIMIT = 200_000;

/** The event bus as the integration's `events` port: the dispatcher's own `subscribe`. */
function eventBusOf(dispatcher: EventDispatcher): IntegrationEventBus {
  return {
    subscribe: (type, handler) =>
      dispatcher.subscribe(type, (event, context) => handler(event, context)),
  };
}

/**
 * Telegram wiring (ADR-0057). The integration exists only with `TELEGRAM_BOT_TOKEN` and both
 * allowlists. This file implements the integration's small ports over the real chat use case, the
 * approval use cases, the job queue and the audit log; the integration itself imports none of them.
 * The token goes nowhere but into the integration (it builds the Bot API client).
 */
export function wireTelegram(parts: TelegramWiringParts): TelegramStack {
  const config = parts.config;
  if (config === undefined) {
    parts.logger.info({ enabled: false }, "telegram disabled: token or allowlists not set");
    return {
      integration: undefined,
      channel: undefined,
      onApprovalRequired: () => undefined,
      attach: () => undefined,
    };
  }
  const cursors = scopeSyncCursors(
    createSqliteSyncCursorStore(parts.database),
    TELEGRAM_INTEGRATION_ID,
    () => parts.clock.now(),
  );
  let runtime: TelegramRuntime | undefined;
  let service: TelegramService | undefined;

  const requireRuntime = (): TelegramRuntime => {
    if (runtime === undefined) throw new Error("TelegramNotAttached");
    return runtime;
  };

  const chat: TelegramChatPort = {
    createConversation: () => requireRuntime().repositories.conversations.create({}).id,
    send: (conversationId, text) => {
      const live = requireRuntime();
      if (live.chat === undefined) return { status: "unavailable" };
      try {
        return { status: "started", runId: live.chat.sendMessage({ conversationId, text }).runId };
      } catch (error) {
        if (!(error instanceof SendMessageError)) return { status: "unavailable" };
        switch (error.code) {
          case "conversation_busy":
            return { status: "busy" };
          case "conversation_not_found":
          case "conversation_archived":
            return { status: "gone" };
          case "invalid_text":
            return { status: "invalid" };
          case "capacity_exceeded":
          case "shutting_down":
            return { status: "unavailable" };
        }
      }
    },
    observeRun: (runId, onEnd) => {
      const live = requireRuntime();
      let ended = false;
      const finish = (end: "completed" | "failed" | "cancelled" | "interrupted"): void => {
        if (ended) return;
        ended = true;
        onEnd(end);
      };
      const run = live.repositories.runs.get(runId);
      if (run === null) {
        finish("interrupted");
        return () => undefined;
      }
      const alreadyEnded = endOf(run.status);
      if (alreadyEnded !== undefined) {
        finish(alreadyEnded);
        return () => undefined;
      }
      const result = live.bus.subscribe(runId, {
        onEvent: (event: AntonEvent) => {
          if (!isTerminalEvent(event)) return;
          finish(
            event.type === "run.completed"
              ? "completed"
              : event.type === "run.failed"
                ? "failed"
                : "cancelled",
          );
        },
        onClose: () => {
          // The run is over or the bus closed: the stored status tells which.
          const after = live.repositories.runs.get(runId);
          finish(after === null ? "interrupted" : (endOf(after.status) ?? "interrupted"));
        },
      });
      if (result.status === "subscribed") {
        for (const event of result.replay) {
          if (isTerminalEvent(event)) {
            finish(
              event.type === "run.completed"
                ? "completed"
                : event.type === "run.failed"
                  ? "failed"
                  : "cancelled",
            );
          }
        }
        if (result.runEnded) {
          const after = live.repositories.runs.get(runId);
          finish(after === null ? "interrupted" : (endOf(after.status) ?? "interrupted"));
        }
        return () => {
          result.subscription.unsubscribe();
        };
      }
      // The run has no buffer here (a restart, an evicted buffer): its stored state decides, and a
      // run that is still waiting for an approval is observed by polling its row.
      return pollRunRow(live, runId, finish);
    },
    readAnswer: (runId): AnswerResult => readAnswer(requireRuntime(), runId),
  };

  const approvals: TelegramApprovalPort = {
    view: (approvalId) => {
      const live = requireRuntime();
      const detail = live.approvals?.detail(approvalId);
      if (detail === undefined || detail === null) return undefined;
      const tool = live.toolName(detail.toolId);
      return {
        id: detail.id,
        runId: detail.runId,
        conversationId: detail.conversationId,
        // The registry display name, never model text.
        toolName: tool ?? detail.toolName,
        risk: detail.risk,
        summary: detail.summary,
        argumentsHash: detail.argumentsHash,
        expiresAt: detail.expiresAt,
        status: detail.status,
        overdue: detail.overdue,
        reviewable: live.approvals?.isReviewable(approvalId) === true,
        fullyShown: isSummaryFullyShown(detail.toolId),
      };
    },
    decide: (approvalId, decision, echoedHash) => {
      const live = requireRuntime();
      if (live.approvals === undefined || live.approvalUseCases === undefined) {
        return { outcome: "unreadable" };
      }
      const stored = live.repositories.approvals.get(approvalId);
      if (stored === null) return { outcome: "not_found" };
      // The port echoes the stored hash back, so this equality is trivially true here. The real
      // binding of a button to what it approves is the MAC checked by the integration (it covers
      // the stored hash), plus the reviewable check below. Kept as a cheap defence in depth.
      if (stored.argumentsHash !== echoedHash) return { outcome: "stale" };
      if (stored.status === "pending" && stored.expiresAt <= parts.clock.now().toISOString()) {
        return { outcome: "expired" };
      }
      if (decision === "approve" && stored.status === "pending") {
        if (!live.approvals.isReviewable(approvalId)) return { outcome: "not_reviewable" };
      }
      // The fixed actor of the approval API: a Telegram button is the owner's decision, bound to
      // the allowlisted user and chat checked before this point.
      const result = live.approvalUseCases.decideApproval(approvalId, decision, "user", "telegram");
      switch (result.outcome) {
        case "decided":
          return { outcome: "decided", status: result.status };
        case "stale": {
          const after = live.repositories.approvals.get(approvalId);
          return { outcome: after?.status === "expired" ? "expired" : "stale" };
        }
        case "not_found":
          return { outcome: "not_found" };
        case "unreadable":
          return { outcome: "unreadable" };
      }
    },
  };

  const guard: TelegramEffectGuard = {
    once: async (key, effect) => {
      const live = requireRuntime();
      await live.guard.runChecked(TELEGRAM_DELIVER_JOB_TYPE, key, effect);
    },
  };

  const handle = createTelegramIntegration({
    config: {
      botToken: config.botToken,
      allowedUserIds: config.allowedUserIds,
      allowedChatIds: config.allowedChatIds,
    },
    clock: parts.clock,
    cursors,
    // Late-bound: the dispatcher exists after the notification service and the queue.
    events: {
      subscribe: (type, handler) => eventBusOf(requireRuntime().events).subscribe(type, handler),
    },
    logger: parts.integrationLogger,
    log: {
      info: (fields, message) => {
        parts.logger.info(fields, message);
      },
      warn: (fields, message) => {
        parts.logger.warn(fields, message);
      },
    },
    sink: {
      dispatch: async (event) => {
        const live = requireRuntime();
        const result = await live.events.dispatch(event);
        return { status: result.status, failed: result.failed };
      },
    },
    audit: {
      senderRejected: (fact) => {
        // Best effort: a rejection is telemetry. Hash and closed codes only.
        parts.audit.recordTelemetry({
          type: "integration.sender_rejected",
          actor: "system",
          resourceType: "integration",
          resourceId: integrationResourceId(TELEGRAM_INTEGRATION_ID),
          metadata: {
            integrationId: TELEGRAM_INTEGRATION_ID,
            source: fact.source,
            reason: fact.reason,
            senderHash: fact.senderHash,
          },
        });
      },
    },
    chat,
    approvals,
    outbox: {
      enqueue: (job, idempotencyKey) => {
        requireRuntime().queue.enqueue({
          type: TELEGRAM_DELIVER_JOB_TYPE,
          // Plain JSON: optional fields that are absent are dropped, never `undefined`.
          payload: JSON.parse(JSON.stringify(job)) as JsonValue,
          idempotencyKey,
          maxAttempts: TELEGRAM_MAX_DELIVERY_ATTEMPTS,
          // The delivery guard marks each piece after it is sent, so a repeat sends only what is
          // missing. At worst one piece is sent twice after a crash in the narrow gap.
          replaySafe: true,
        });
      },
    },
    guard,
    redact: parts.redact,
    onService: (built) => {
      service = built;
    },
    ...(parts.fetch === undefined ? {} : { fetch: parts.fetch }),
    ...(parts.sleep === undefined ? {} : { sleep: parts.sleep }),
    ...(parts.pollTimeoutSeconds === undefined
      ? {}
      : { pollTimeoutSeconds: parts.pollTimeoutSeconds }),
  });
  const channel = createTelegramChannel(() => service);

  return {
    integration: handle.integration,
    channel: {
      id: channel.id,
      interruptive: channel.interruptive,
      deliver: (notification, change) => {
        channel.deliver(notification, change);
      },
    },
    onApprovalRequired: (approvalId) => {
      try {
        service?.onApprovalRequired(approvalId);
      } catch {
        parts.logger.warn({ code: "approval_notice_failed" }, "telegram approval message failed");
      }
    },
    attach: (live) => {
      runtime = live;
      live.handlers.register(deliveryHandler(() => service));
    },
  };
}

function endOf(status: string): "completed" | "failed" | "cancelled" | "interrupted" | undefined {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      return undefined;
  }
}

const RUN_ROW_POLL_MS = 2_000;

/** Fallback for a run without a bus buffer: look at the stored status until it ends. */
function pollRunRow(
  live: TelegramRuntime,
  runId: string,
  finish: (end: "completed" | "failed" | "cancelled" | "interrupted") => void,
): () => void {
  const timer = setInterval(() => {
    const run = live.repositories.runs.get(runId);
    const end = run === null ? "interrupted" : endOf(run.status);
    if (end === undefined) return;
    clearInterval(timer);
    finish(end);
  }, RUN_ROW_POLL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

function readAnswer(live: TelegramRuntime, runId: string): AnswerResult {
  const run = live.repositories.runs.get(runId);
  if (run === null) return { status: "missing" };
  if (run.status === "failed") return { status: "failed" };
  if (run.status === "cancelled") return { status: "cancelled" };
  if (run.status === "interrupted") return { status: "interrupted" };
  if (run.status !== "completed") return { status: "missing" };
  // The run's own `assistantMessageId` is its FIRST placeholder: after a tool round the final
  // answer is a later message. The conversation takes one run at a time, so the last complete
  // assistant message is this run's answer.
  const rows = live.repositories.messages.listRecent(run.conversationId, 50);
  const row = rows.findLast(
    (candidate) => candidate.message.role === "assistant" && candidate.status === "complete",
  );
  if (row === undefined || row.message.role !== "assistant") return { status: "missing" };
  const text = row.message.content.map((part) => part.text).join("");
  if (text.trim() === "") return { status: "empty" };
  return { status: "text", text: text.slice(0, ANSWER_TEXT_LIMIT) };
}

/**
 * The `telegram.deliver` job. A closed `TelegramDeliveryError` becomes a transient failure (the
 * queue backs off and retries, so a send failure never loses an answer) or a permanent one.
 * Nothing from Telegram, the payload or the answer reaches the error: only a closed code.
 */
function deliveryHandler(getService: () => TelegramService | undefined): JobHandler<OutboundJob> {
  return {
    type: TELEGRAM_DELIVER_JOB_TYPE,
    payloadSchema: outboundJobSchema,
    async run(payload, context) {
      const service = getService();
      if (service === undefined) throw new TransientError("telegram_starting");
      try {
        await service.deliver(
          payload,
          effectKey(context.job),
          context.signal,
          context.job.attempts,
        );
      } catch (error) {
        if (error instanceof TelegramDeliveryError) {
          const code = error.code.replace(/[^a-z0-9_]/g, "_").slice(0, 40);
          if (error.retryable) throw new TransientError(`telegram_${code}`);
          throw new PermanentError(`telegram_${code}`);
        }
        throw new PermanentError("telegram_internal_error");
      }
      return undefined;
    },
  };
}
