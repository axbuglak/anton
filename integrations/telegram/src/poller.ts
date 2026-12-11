import type { Clock, ScopedSyncCursors } from "@anton/domain";
import type { IntegrationErrorCode } from "@anton/tool-registry";
import { TelegramApiError } from "./bot-api.js";
import type { BotApi } from "./bot-api.js";
import { hashSender } from "./callback-data.js";
import type { OwnerAllowlist } from "./updates.js";
import { authorize, parseUpdate, rawUpdateId } from "./updates.js";
import type { Sleep, TelegramAudit, TelegramEventSink, TelegramLog } from "./types.js";
import { TELEGRAM_UPDATE_EVENT_TYPE, UPDATES_CURSOR } from "./types.js";

export const POLL_TIMEOUT_SECONDS = 25;
export const POLL_BATCH_LIMIT = 20;
const MAX_HANDLER_RETRIES = 3;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const AUDIT_WINDOW_MS = 10 * 60_000;
const MAX_AUDIT_KEYS = 256;
/** At most this many rejection rows per window, whoever sends: a flood cannot fill the audit table. */
const MAX_AUDIT_ROWS_PER_WINDOW = 20;
/**
 * A message older than this when it is fetched is not run: after a disable, an outage or a long
 * restart the owner may no longer want it, and a stale command must not execute late.
 */
export const MAX_MESSAGE_AGE_SECONDS = 15 * 60;
const RETRYABLE_DISPATCH_CODES: ReadonlySet<string> = new Set(["rate_limited", "queue_full"]);

export type PollerState = "starting" | "polling" | "backoff" | "auth_failed" | "stopped";

export interface PollerHealth {
  readonly state: PollerState;
  readonly code: IntegrationErrorCode | null;
  readonly failures: number;
}

export interface PollerCounters {
  /** Updates dropped because the sender or chat is not the owner's. Counts only. */
  rejected: number;
  /** Updates the dispatcher had already seen (a redelivery): handled once, never twice. */
  replayed: number;
  /** Elements that were not well-formed updates. */
  malformed: number;
  handed: number;
}

export interface PollerDeps {
  readonly api: BotApi;
  readonly cursors: ScopedSyncCursors;
  readonly allow: OwnerAllowlist;
  readonly sink: TelegramEventSink;
  readonly audit: TelegramAudit;
  readonly senderKey: Buffer;
  readonly clock: Clock;
  readonly sleep: Sleep;
  readonly log: TelegramLog;
  readonly counters: PollerCounters;
  readonly pollTimeoutSeconds?: number;
  onHealth(health: PollerHealth): void;
}

export interface Poller {
  /** Runs until `signal` aborts or the token is refused. Never rejects. */
  run(signal: AbortSignal): Promise<void>;
}

function codeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const { code } = error;
  return typeof code === "string" ? code : undefined;
}

/** Read through a function: the loop condition narrows `signal.aborted`, but an await changes it. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function backoffMs(failures: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 10));
}

export function integrationCodeFor(error: unknown): IntegrationErrorCode {
  if (!(error instanceof TelegramApiError)) return "internal_error";
  switch (error.code) {
    case "unauthorized":
      return "auth_failed";
    case "rate_limited":
      return "rate_limited";
    case "timeout":
      return "timeout";
    case "network":
    case "server_error":
    case "conflict":
    case "forbidden":
    case "aborted":
    case "bad_request":
      return "unavailable";
    case "bad_response":
      return "bad_response";
  }
}

/**
 * Long polling over `getUpdates` (ADR-0057). The offset lives in `sync_cursors` and moves only
 * after an update was handed over (dispatched to the event dispatcher, which dedupes by id) or was
 * deliberately dropped. An update whose id is not above the stored offset is skipped, so a replay
 * or an out-of-order id never reaches the use case twice.
 */
export function createPoller(deps: PollerDeps): Poller {
  const timeoutSeconds = deps.pollTimeoutSeconds ?? POLL_TIMEOUT_SECONDS;
  const auditedAt = new Map<string, number>();
  let auditWindow = { startedAt: 0, rows: 0 };
  /** Handler failures per update id (the dispatcher already holds a dedupe row for the first id). */
  const handlerFailures = new Map<number, number>();

  function lastHandled(): number | undefined {
    const stored = deps.cursors.get(UPDATES_CURSOR);
    if (stored === undefined) return undefined;
    const parsed = Number(stored);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }

  /**
   * Moves the offset after an update was handled. A NEW id (one the dispatcher had not seen) sets it
   * even downwards: after a long quiet spell Telegram may restart ids at a random value (needs
   * re-verification), and a cursor stuck above them would starve the bot. A SEEN id only raises
   * it, so a redelivered batch converges instead of looping. What stops a second run is the
   * dispatcher's dedupe by id, never this cursor.
   */
  function advance(updateId: number, fresh: boolean): void {
    const last = lastHandled();
    if (!fresh && last !== undefined && updateId <= last) return;
    deps.cursors.set(UPDATES_CURSOR, String(updateId));
  }

  function recordRejection(
    source: "message" | "callback",
    reason: "user_not_allowed" | "chat_not_allowed" | "chat_not_private" | "sender_unknown",
    senderId: number | undefined,
  ): void {
    deps.counters.rejected += 1;
    const senderHash = senderId === undefined ? undefined : hashSender(deps.senderKey, senderId);
    const key = `${senderHash ?? "none"}:${source}:${reason}`;
    const now = deps.clock.now().getTime();
    const last = auditedAt.get(key);
    if (last !== undefined && now - last < AUDIT_WINDOW_MS) return;
    if (now - auditWindow.startedAt >= AUDIT_WINDOW_MS) auditWindow = { startedAt: now, rows: 0 };
    if (auditWindow.rows >= MAX_AUDIT_ROWS_PER_WINDOW) return;
    auditWindow.rows += 1;
    if (auditedAt.size >= MAX_AUDIT_KEYS) auditedAt.clear();
    auditedAt.set(key, now);
    try {
      deps.audit.senderRejected({ source, reason, senderHash });
    } catch {
      // Best effort: a failed audit write must not stall polling. The counter above still counts.
    }
    deps.log.warn(
      { source, reason, rejectedTotal: deps.counters.rejected },
      "telegram sender dropped",
    );
  }

  function eventIdFor(updateId: number): string {
    const failures = handlerFailures.get(updateId) ?? 0;
    return failures === 0
      ? `tg-${String(updateId)}`
      : `tg-${String(updateId)}-r${String(failures)}`;
  }

  type BatchResult = "ok" | "retry_later" | "protocol_error";

  async function handOver(raw: unknown, updateId: number): Promise<"advanced" | "retry_later"> {
    const update = parseUpdate(raw);
    if (update === undefined || update.kind === "other") {
      advance(updateId, true);
      return "advanced";
    }
    const verdict = authorize(update, deps.allow);
    if (!verdict.ok) {
      recordRejection(update.kind, verdict.reason, verdict.senderId);
      advance(updateId, true);
      return "advanced";
    }
    const now = deps.clock.now();
    const payload =
      update.kind === "message" &&
      update.date !== undefined &&
      now.getTime() / 1000 - update.date > MAX_MESSAGE_AGE_SECONDS
        ? { ...update, stale: true }
        : update;
    let fresh = true;
    try {
      const result = await deps.sink.dispatch({
        // The dispatcher records the id BEFORE the handler runs. After a failed handler the same id
        // would read as a duplicate and the update would be lost, so a retry uses a new id. The
        // handler fails only before any side effect (see `handleInbound`), so no run is doubled.
        id: eventIdFor(updateId),
        type: TELEGRAM_UPDATE_EVENT_TYPE,
        // The time we saw it: the dispatcher's freshness window is about replays, not about when
        // the owner typed.
        occurredAt: now.toISOString(),
        payload,
      });
      if (result.failed > 0) {
        const failures = (handlerFailures.get(updateId) ?? 0) + 1;
        handlerFailures.set(updateId, failures);
        if (failures <= MAX_HANDLER_RETRIES) return "retry_later";
        deps.log.warn({ failures }, "telegram update dropped after failed handlers");
      }
      handlerFailures.delete(updateId);
      if (result.status === "duplicate") {
        fresh = false;
        deps.counters.replayed += 1;
      }
    } catch (error) {
      const code = codeOf(error);
      if (code !== undefined && RETRYABLE_DISPATCH_CODES.has(code)) return "retry_later";
      // Anything else is a rejected shape: dropping it is better than a poison update that
      // blocks every later one. Counts and a code only.
      deps.log.warn({ code: code ?? "unknown" }, "telegram update not accepted");
    }
    if (fresh) deps.counters.handed += 1;
    advance(updateId, fresh);
    return "advanced";
  }

  async function processBatch(
    batch: readonly unknown[],
    signal: AbortSignal,
  ): Promise<BatchResult> {
    let malformed = 0;
    for (const raw of batch) {
      if (signal.aborted) return "ok";
      const updateId = rawUpdateId(raw);
      if (updateId === undefined) {
        malformed += 1;
        deps.counters.malformed += 1;
        continue;
      }
      if ((await handOver(raw, updateId)) === "retry_later") return "retry_later";
    }
    return batch.length > 0 && malformed === batch.length ? "protocol_error" : "ok";
  }

  async function run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    const fail = async (code: IntegrationErrorCode, delayMs: number): Promise<void> => {
      failures += 1;
      deps.onHealth({ state: "backoff", code, failures });
      try {
        await deps.sleep(delayMs, signal);
      } catch {
        // Aborted: the loop condition ends the run.
      }
    };
    deps.onHealth({ state: "starting", code: null, failures: 0 });
    while (!signal.aborted) {
      let batch: readonly unknown[];
      try {
        const last = lastHandled();
        batch = await deps.api.getUpdates({
          offset: last === undefined ? undefined : last + 1,
          limit: POLL_BATCH_LIMIT,
          timeoutSeconds,
          signal,
        });
      } catch (error) {
        if (isAborted(signal)) break;
        if (error instanceof TelegramApiError && error.code === "unauthorized") {
          // No retry loop against a refused token: it would only hammer the API.
          deps.onHealth({ state: "auth_failed", code: "auth_failed", failures: failures + 1 });
          return;
        }
        const delay =
          error instanceof TelegramApiError && error.code === "rate_limited"
            ? (error.retryAfterSeconds ?? 1) * 1000
            : backoffMs(failures + 1);
        await fail(integrationCodeFor(error), delay);
        continue;
      }
      let result: BatchResult;
      try {
        result = await processBatch(batch, signal);
      } catch (error) {
        // A cursor write that failed: stay put and try again, never skip ahead.
        deps.log.warn(
          { errorClass: error instanceof Error ? error.constructor.name : "unknown" },
          "telegram batch failed",
        );
        await fail("internal_error", backoffMs(failures + 1));
        continue;
      }
      if (result === "ok") {
        failures = 0;
        deps.onHealth({ state: "polling", code: null, failures: 0 });
        continue;
      }
      await fail(
        result === "retry_later" ? "rate_limited" : "protocol_error",
        backoffMs(failures + 1),
      );
    }
    deps.onHealth({ state: "stopped", code: null, failures: 0 });
  }

  return { run };
}
