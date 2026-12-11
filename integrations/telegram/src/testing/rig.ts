import { createInMemorySyncCursorStore, scopeSyncCursors } from "@anton/domain";
import type { ScopedSyncCursors, SyncCursorStore } from "@anton/domain";
import type { IntegrationEvent } from "@anton/tool-registry";
import { vi } from "vitest";
import { createFakeBotApi } from "./fake-bot-api.js";
import type { FakeBotApi } from "./fake-bot-api.js";
import { createTelegramIntegration } from "../integration.js";
import type { TelegramIntegrationHandle } from "../integration.js";
import type { TelegramService } from "../service.js";
import { TelegramDeliveryError } from "../types.js";
import type {
  AnswerResult,
  OutboundJob,
  RunEnd,
  SendResult,
  TelegramApprovalView,
  TelegramEffectGuard,
  DecisionOutcome,
} from "../types.js";

// A test rig for the Telegram integration over fakes of every port: a fake Bot API, an in-memory
// dispatcher with the id dedupe of ADR-0052, an outbox that behaves like the queue (idempotency
// key, retry of a retryable failure) and a fake chat. Everything is synchronous and ordered by
// `vi.waitFor`, never by a fixed sleep.

export const TOKEN = "123456789:AAExampleTokenValueForTestsOnly_0123456789";
export const OWNER = 4242;
export const STRANGER = 777;
export const NOW = new Date("2026-12-11T10:00:00.000Z");

export interface Captured {
  readonly logs: string[];
  readonly audits: { source: string; reason: string; senderHash: string | undefined }[];
  readonly sends: { conversationId: string; text: string }[];
  readonly decisions: { approvalId: string; decision: string; hash: string }[];
}

export interface RigOptions {
  readonly store?: SyncCursorStore;
  readonly config?: unknown;
  readonly approvals?: Map<string, TelegramApprovalView>;
  readonly conversationOf?: (approvalId: string) => string | null;
  readonly sendResult?: (text: string) => SendResult;
  readonly decide?: (approvalId: string, decision: string) => DecisionOutcome;
  readonly api?: FakeBotApi;
  readonly clockMs?: () => number;
  /** The first update handler throws once (a handler failure the dispatcher counts). */
  readonly failHandlerOnce?: boolean;
}

interface QueuedJob {
  readonly job: OutboundJob;
  readonly key: string;
  attempts: number;
  done: boolean;
}

export function createRig(options: RigOptions = {}) {
  return buildRig(options);
}

function buildRig(options: RigOptions) {
  const api = options.api ?? createFakeBotApi();
  const store = options.store ?? createInMemorySyncCursorStore();
  const cursors: ScopedSyncCursors = scopeSyncCursors(store, "telegram", () => NOW);
  const captured: Captured = { logs: [], audits: [], sends: [], decisions: [] };
  const seen = new Set<string>();
  const handlers: ((event: IntegrationEvent) => void)[] = [];
  const queued = new Map<string, QueuedJob>();
  const sentKeys = new Set<string>();
  const sleeps: number[] = [];
  const runEnds = new Map<string, (end: RunEnd) => void>();
  const answers = new Map<string, AnswerResult>();
  const approvals = options.approvals ?? new Map<string, TelegramApprovalView>();
  let failedOnce = false;
  let conversations = 0;
  let runs = 0;
  let service: TelegramService | undefined;
  const currentNow = (): number => options.clockMs?.() ?? NOW.getTime();

  const guard: TelegramEffectGuard = {
    once: async (key, effect) => {
      if (sentKeys.has(key)) return;
      await effect();
      sentKeys.add(key);
    },
  };

  const handle: TelegramIntegrationHandle = createTelegramIntegration({
    config: options.config ?? {
      botToken: TOKEN,
      allowedUserIds: [OWNER],
      allowedChatIds: [OWNER],
    },
    clock: { now: () => new Date(currentNow()) },
    cursors,
    events: {
      subscribe: (_type, handler) => {
        const wrapped = (event: IntegrationEvent): void => {
          // Synchronous throw is kept, as the dispatcher would see it.
          const outcome = handler(event, {});
          void outcome;
        };
        handlers.push(wrapped);
        return () => {
          handlers.splice(handlers.indexOf(wrapped), 1);
        };
      },
    },
    log: {
      info: (fields, message) => captured.logs.push(JSON.stringify([fields, message])),
      warn: (fields, message) => captured.logs.push(JSON.stringify([fields, message])),
    },
    logger: {
      warn: (fields, message) => captured.logs.push(JSON.stringify([fields, message])),
    },
    sink: {
      dispatch: (event) => {
        // The dedupe of ADR-0052: an external id is handled once, ever.
        if (seen.has(event.id)) return Promise.resolve({ status: "duplicate", failed: 0 });
        seen.add(event.id);
        let failed = 0;
        for (const handler of [...handlers]) {
          // Like the dispatcher: a throwing handler is counted, never rethrown.
          try {
            if (options.failHandlerOnce === true && !failedOnce) {
              failedOnce = true;
              throw new Error("handler failed");
            }
            handler({
              id: event.id,
              type: event.type,
              category: "external",
              occurredAt: event.occurredAt,
              payload: event.payload,
            });
          } catch {
            failed += 1;
          }
        }
        return Promise.resolve({ status: "dispatched", failed });
      },
    },
    audit: {
      senderRejected: (fact) => {
        captured.audits.push(fact);
      },
    },
    chat: {
      createConversation: () => {
        conversations += 1;
        return `conv_${String(conversations)}`;
      },
      send: (conversationId, text) => {
        captured.sends.push({ conversationId, text });
        const result = options.sendResult?.(text);
        if (result !== undefined) return result;
        runs += 1;
        return { status: "started", runId: `run_${String(runs)}` };
      },
      observeRun: (runId, onEnd) => {
        runEnds.set(runId, onEnd);
        return () => {
          runEnds.delete(runId);
        };
      },
      readAnswer: (runId) => answers.get(runId) ?? { status: "missing" },
    },
    approvals: {
      view: (id) => {
        const view = approvals.get(id);
        if (view === undefined) return undefined;
        const conversation = options.conversationOf?.(id);
        return conversation === undefined ? view : { ...view, conversationId: conversation };
      },
      decide: (approvalId, decision, hash) => {
        captured.decisions.push({ approvalId, decision, hash });
        return (
          options.decide?.(approvalId, decision) ?? {
            outcome: "decided",
            status: decision === "approve" ? "approved" : "rejected",
          }
        );
      },
    },
    outbox: {
      enqueue: (job, key) => {
        if (queued.has(key)) return;
        queued.set(key, { job, key, attempts: 0, done: false });
      },
    },
    guard,
    redact: (text) => text.replaceAll(TOKEN, "[redacted]"),
    fetch: api.fetch,
    sleep: (ms, signal) => {
      sleeps.push(ms);
      return signal.aborted ? Promise.reject(new Error("aborted")) : Promise.resolve();
    },
    pollTimeoutSeconds: 1,
    onService: (built) => {
      service = built;
    },
  });

  const owner = (): TelegramService => {
    if (service === undefined) throw new Error("no service");
    return service;
  };

  /** Runs every queued job once (a failed retryable one stays queued). Returns how many ran. */
  async function flush(signal: AbortSignal = new AbortController().signal): Promise<number> {
    let ran = 0;
    for (const entry of [...queued.values()]) {
      if (entry.done) continue;
      entry.attempts += 1;
      try {
        await owner().deliver(entry.job, entry.key, signal, entry.attempts);
        entry.done = true;
      } catch (error) {
        if (!(error instanceof TelegramDeliveryError) || !error.retryable) entry.done = true;
      }
      ran += 1;
    }
    return ran;
  }

  async function started(): Promise<void> {
    handle.integration.tools.register({
      list: () => [],
      get: () => undefined,
    } as never);
    await handle.integration.start();
  }

  return {
    api,
    store,
    cursors,
    handle,
    captured,
    queued,
    sleeps,
    approvals,
    started,
    flush,
    owner,
    /** The jobs still waiting, by kind. */
    pending: () => [...queued.values()].filter((entry) => !entry.done).map((entry) => entry.job),
    allJobs: () => [...queued.values()].map((entry) => entry.job),
    finishRun: (runId: string, end: RunEnd, answer?: AnswerResult) => {
      if (answer !== undefined) answers.set(runId, answer);
      runEnds.get(runId)?.(end);
    },
    waitForJobs: (count: number) =>
      vi.waitFor(() => {
        if (queued.size < count) throw new Error(`waiting for ${String(count)} jobs`);
      }),
    waitForCursor: (value: string) =>
      vi.waitFor(() => {
        if (cursors.get("updates") !== value) throw new Error("cursor not there yet");
      }),
    handlerCount: () => handlers.length,
  };
}

export function approvalView(
  id: string,
  overrides: Partial<TelegramApprovalView> = {},
): TelegramApprovalView {
  return {
    id,
    runId: "run_1",
    conversationId: "conv_1",
    toolName: "Create note",
    risk: "medium",
    summary: "Folder: Anton/Inbox. Body: 40 characters.",
    argumentsHash: "a".repeat(64),
    expiresAt: "2026-12-11T10:10:00.000Z",
    status: "pending",
    overdue: false,
    reviewable: true,
    fullyShown: true,
    ...overrides,
  };
}
