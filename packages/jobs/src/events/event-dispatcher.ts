import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Clock } from "@anton/domain";
import type { SqliteDatabase } from "@anton/database";
import type { JobQueue } from "../job-queue.js";
import {
  EventDispatchError,
  JOB_KEY_PATTERN,
  eventEnvelopeSchema,
  type AppEvent,
  type EventDefinition,
  type EventHandler,
  type HandlerContext,
  type HandlerFailureCode,
} from "./event.js";

export const DEFAULT_DEDUPE_MAX_ROWS = 10_000;
export const DEFAULT_DEDUPE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_HANDLER_TIMEOUT_MS = 1_000;
export const DEFAULT_MAX_PENDING_PER_TYPE = 1_000;
export const DEFAULT_MAX_NEW_EXTERNAL_PER_MINUTE = 600;
export const DEFAULT_PRUNE_EVERY_INSERTS = 100;
const PRUNE_INTERVAL_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
/** Clock skew tolerated for an event stamped slightly in the future. */
const FUTURE_SKEW_MS = 5 * 60_000;
const JOB_KEY_HASH_CHARS = 32;

export interface DispatchResult {
  readonly status: "dispatched" | "duplicate";
  readonly handled: number;
  readonly failed: number;
}

export interface HandlerFailure {
  readonly eventId: string;
  readonly type: string;
  readonly code: HandlerFailureCode;
}

export interface EventDispatcherOptions {
  readonly database: SqliteDatabase;
  readonly queue: JobQueue;
  readonly clock: Clock;
  readonly definitions: readonly EventDefinition[];
  /** Ids and a closed code only. There is no audit event kind for this today (ADR-0052). */
  readonly onHandlerError?: (failure: HandlerFailure) => void;
  readonly handlerTimeoutMs?: number;
  readonly dedupeMaxRows?: number;
  readonly dedupeMaxAgeMs?: number;
  readonly maxPendingPerType?: number;
  readonly maxNewExternalPerMinute?: number;
  readonly pruneEveryInserts?: number;
}

export interface EventDispatcher {
  /** Returns the unsubscribe function. Handlers of a type run in subscription order. */
  subscribe<T>(type: string, handler: EventHandler<T>): () => void;
  dispatch(event: unknown): Promise<DispatchResult>;
}

/**
 * Application reactions to events (observer), separate from the per-run SSE bus. The dispatch
 * path is bounded: each handler has a timeout and slow work is queued, never run here.
 */
export function createEventDispatcher(options: EventDispatcherOptions): EventDispatcher {
  const { database, queue, clock } = options;
  const definitions = new Map(options.definitions.map((d) => [d.type, d]));
  const handlers = new Map<string, EventHandler[]>();
  const chains = new Map<string, Promise<unknown>>();
  const timeoutMs = options.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS;
  const maxRows = options.dedupeMaxRows ?? DEFAULT_DEDUPE_MAX_ROWS;
  const maxAgeMs = options.dedupeMaxAgeMs ?? DEFAULT_DEDUPE_MAX_AGE_MS;

  const maxPending = options.maxPendingPerType ?? DEFAULT_MAX_PENDING_PER_TYPE;
  const maxNew = options.maxNewExternalPerMinute ?? DEFAULT_MAX_NEW_EXTERNAL_PER_MINUTE;
  const pruneEvery = options.pruneEveryInserts ?? DEFAULT_PRUNE_EVERY_INSERTS;
  const pending = new Map<string, number>();
  const rate = new Map<string, { windowStart: number; count: number }>();
  // The event types whose handlers are on the current async call path (re-entrancy guard).
  const active = new AsyncLocalStorage<ReadonlySet<string>>();
  let insertsSincePrune = 0;
  let lastPruneAt: number | undefined;

  const exists = database.prepare(
    "SELECT 1 FROM event_dedupe WHERE event_type = ? AND event_id = ?",
  );
  const insert = database.prepare(
    "INSERT OR IGNORE INTO event_dedupe (event_id, event_type, seen_at) VALUES (?, ?, ?)",
  );
  const pruneAge = database.prepare("DELETE FROM event_dedupe WHERE seen_at < ?");
  const pruneCount = database.prepare(
    `DELETE FROM event_dedupe WHERE event_id IN (
       SELECT event_id FROM event_dedupe ORDER BY seen_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
  );

  /** Time window for external events: an id evicted from the table cannot be replayed past it. */
  function assertFresh(event: AppEvent): void {
    const now = clock.now().getTime();
    const at = new Date(event.occurredAt).getTime();
    if (at < now - maxAgeMs) throw new EventDispatchError("event_too_old");
    if (at > now + FUTURE_SKEW_MS) throw new EventDispatchError("event_in_future");
  }

  /** Caps new ids per type per minute, so a flood cannot push real ids out of the bounded table. */
  function assertUnderRate(type: string, now: number): void {
    const bucket = rate.get(type);
    if (bucket === undefined || now - bucket.windowStart >= RATE_WINDOW_MS) return;
    if (bucket.count >= maxNew) throw new EventDispatchError("rate_limited");
  }

  function countNew(type: string, now: number): void {
    const bucket = rate.get(type);
    if (bucket === undefined || now - bucket.windowStart >= RATE_WINDOW_MS) {
      rate.set(type, { windowStart: now, count: 1 });
      return;
    }
    bucket.count += 1;
  }

  /** Only a real insert prunes, and only every N inserts or once a minute. */
  function maybePrune(now: number): void {
    lastPruneAt ??= now;
    insertsSincePrune += 1;
    if (insertsSincePrune < pruneEvery && now - lastPruneAt < PRUNE_INTERVAL_MS) return;
    insertsSincePrune = 0;
    lastPruneAt = now;
    pruneAge.run(new Date(now - maxAgeMs).toISOString());
    pruneCount.run(maxRows);
  }

  /** True when the id is new. One atomic insert, so a restart or a race cannot double-handle. */
  function firstSight(event: AppEvent): boolean {
    if (exists.get(event.type, event.id) !== undefined) return false;
    const now = clock.now().getTime();
    assertUnderRate(event.type, now);
    const inserted = insert.run(event.id, event.type, new Date(now).toISOString()).changes > 0;
    if (!inserted) return false;
    countNew(event.type, now);
    maybePrune(now);
    return true;
  }

  function contextFor(event: AppEvent, state: { expired: boolean }): HandlerContext {
    return {
      enqueue: (job) => {
        if (state.expired) throw new EventDispatchError("handler_expired");
        if (!JOB_KEY_PATTERN.test(job.key)) throw new EventDispatchError("invalid_job_key");
        // Hash of a length-prefixed id plus the key: no two (id, key) pairs share a text.
        const digest = createHash("sha256")
          .update(`${String(event.id.length)}:${event.id}:${job.key}`)
          .digest("hex")
          .slice(0, JOB_KEY_HASH_CHARS);
        queue.enqueue({
          type: job.type,
          payload: job.payload,
          idempotencyKey: `evt:${digest}`,
          ...(job.scheduledAt === undefined ? {} : { scheduledAt: job.scheduledAt }),
          ...(job.maxAttempts === undefined ? {} : { maxAttempts: job.maxAttempts }),
          ...(job.replaySafe === undefined ? {} : { replaySafe: job.replaySafe }),
        });
      },
    };
  }

  async function runHandler(
    handler: EventHandler,
    event: AppEvent,
  ): Promise<HandlerFailureCode | null> {
    let timer: NodeJS.Timeout | undefined;
    const state = { expired: false };
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        state.expired = true;
        resolve("timeout");
      }, timeoutMs);
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() =>
          active.run(new Set([...(active.getStore() ?? []), event.type]), () =>
            handler(event, contextFor(event, state)),
          ),
        ),
        timeout,
      ]);
      return outcome === "timeout" ? "handler_timeout" : null;
    } catch {
      // The error can carry event content: only the closed code leaves this function.
      return "handler_failed";
    } finally {
      clearTimeout(timer);
    }
  }

  async function deliver(event: AppEvent): Promise<DispatchResult> {
    if (event.category === "external" && !firstSight(event)) {
      return { status: "duplicate", handled: 0, failed: 0 };
    }
    // A snapshot: a handler that unsubscribes while running does not change this delivery.
    const targets = [...(handlers.get(event.type) ?? [])];
    let failed = 0;
    for (const handler of targets) {
      const code = await runHandler(handler, event);
      if (code === null) continue;
      failed += 1;
      options.onHandlerError?.({ eventId: event.id, type: event.type, code });
    }
    return { status: "dispatched", handled: targets.length - failed, failed };
  }

  return {
    subscribe<T>(type: string, handler: EventHandler<T>): () => void {
      if (!definitions.has(type)) throw new EventDispatchError("unknown_subscription_type");
      const list = handlers.get(type) ?? [];
      const stored = handler as EventHandler;
      handlers.set(type, [...list, stored]);
      return () => {
        handlers.set(
          type,
          (handlers.get(type) ?? []).filter((h) => h !== stored),
        );
      };
    },

    dispatch(input: unknown): Promise<DispatchResult> {
      const envelope = eventEnvelopeSchema.safeParse(input);
      if (!envelope.success) return Promise.reject(new EventDispatchError("invalid_event"));
      const definition = definitions.get(envelope.data.type);
      if (definition === undefined)
        return Promise.reject(new EventDispatchError("unknown_event_type"));
      const payload = definition.payload.safeParse(envelope.data.payload);
      if (!payload.success) return Promise.reject(new EventDispatchError("invalid_event"));
      const event: AppEvent = {
        id: envelope.data.id,
        type: envelope.data.type,
        category: definition.category,
        occurredAt: envelope.data.occurredAt,
        payload: payload.data,
      };
      // One chain per type keeps events of a type in dispatch order even when callers do not await.
      if (active.getStore()?.has(event.type) === true) {
        return Promise.reject(new EventDispatchError("reentrant_dispatch"));
      }
      if ((pending.get(event.type) ?? 0) >= maxPending) {
        return Promise.reject(new EventDispatchError("queue_full"));
      }
      if (event.category === "external") {
        try {
          assertFresh(event);
        } catch (error) {
          return Promise.reject(
            error instanceof Error ? error : new EventDispatchError("invalid_event"),
          );
        }
      }
      pending.set(event.type, (pending.get(event.type) ?? 0) + 1);
      const previous = chains.get(event.type) ?? Promise.resolve();
      const next = previous
        .then(() => deliver(event))
        .finally(() => {
          pending.set(event.type, (pending.get(event.type) ?? 1) - 1);
        });
      chains.set(
        event.type,
        next.catch(() => undefined),
      );
      return next;
    },
  };
}
