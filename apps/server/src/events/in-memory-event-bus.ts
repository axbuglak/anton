import { EventBusError } from "@anton/domain";
import type {
  AntonEvent,
  AntonEventInput,
  Clock,
  EventBus,
  EventListener,
  EventStreamCloseReason,
  SubscribeOptions,
  SubscribeResult,
} from "@anton/domain";
import { isTerminalEvent, parseAntonEventInput } from "@anton/shared";
import { resolveEventBusLimits } from "./event-bus-limits.js";
import type { EventBusLimits } from "./event-bus-limits.js";

export type InMemoryEventBus = EventBus & {
  /** Closes every subscriber with `bus-closed`. Later calls to publish and subscribe throw. */
  close(): void;
  /** Live subscribers of one run, or of all runs. */
  subscriberCount(runId?: string): number;
};

export interface InMemoryEventBusDeps {
  readonly clock: Clock;
  /** Called when a listener throws. It must not throw, but a throw here is contained anyway. */
  onListenerError(error: unknown, context: { runId: string; seq: number }): void;
  readonly limits?: Partial<EventBusLimits>;
}

interface BufferedEvent {
  readonly event: AntonEvent;
  /** UTF-8 bytes of the event JSON, computed once at publish. */
  readonly size: number;
}

interface Subscriber {
  readonly listener: EventListener;
  /** The last `seq` handed to the listener, or covered by its replay. */
  cursor: number;
  active: boolean;
}

interface RunState {
  readonly runId: string;
  readonly conversationId: string;
  readonly buffer: BufferedEvent[];
  readonly subscribers: Set<Subscriber>;
  bufferedSize: number;
  lastSeq: number;
  draining: boolean;
  /** Epoch ms of the terminal event. Set when it is appended, so nothing can follow it. */
  terminalAt: number | null;
}

const NO_OP_SUBSCRIPTION = { unsubscribe: () => undefined };

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function isValidAfterSeq(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Observer pattern in one process. Runs live in a `Map`, delivery is synchronous, and there are
 * no timers: finished runs expire lazily against the injected clock.
 *
 * P2-04 contract: the producer publishes `run.started` synchronously, before it returns the
 * run id to the client. The bus enforces that a run starts with it, and guarantees `seq` order.
 *
 * Events are frozen when stamped, so neither the producer, a listener nor a replay reader can
 * change what the buffer holds.
 */
export function createInMemoryEventBus(deps: InMemoryEventBusDeps): InMemoryEventBus {
  const limits = resolveEventBusLimits(deps.limits);
  const runs = new Map<string, RunState>();
  let closed = false;

  // The hook belongs to the application, and a faulty hook must not break fan-out for the
  // other listeners. This is the only place an error is dropped, and only the hook's own.
  function reportListenerError(error: unknown, runId: string, seq: number): void {
    try {
      deps.onListenerError(error, { runId, seq });
    } catch {
      // Intentionally ignored, see above.
    }
  }

  function closeSubscriber(run: RunState, subscriber: Subscriber, reason: EventStreamCloseReason) {
    try {
      subscriber.listener.onClose(reason);
    } catch (error) {
      reportListenerError(error, run.runId, run.lastSeq);
    }
  }

  function removeSubscriber(run: RunState, subscriber: Subscriber): void {
    subscriber.active = false;
    run.subscribers.delete(subscriber);
  }

  function dropFailedSubscriber(
    run: RunState,
    subscriber: Subscriber,
    error: unknown,
    seq: number,
  ) {
    removeSubscriber(run, subscriber);
    reportListenerError(error, run.runId, seq);
    closeSubscriber(run, subscriber, "listener-failed");
  }

  function oldestBufferedSeq(run: RunState): number | null {
    return run.buffer[0]?.event.seq ?? null;
  }

  // The buffer has no seq gaps, so a seq maps straight to an index. When the buffer was
  // trimmed past `afterSeq`, the result starts at the oldest event that is left.
  function indexAfter(run: RunState, afterSeq: number): number {
    const oldest = oldestBufferedSeq(run);
    if (oldest === null) return 0;
    return Math.max(0, afterSeq + 1 - oldest);
  }

  function bufferedAfter(run: RunState, afterSeq: number): AntonEvent[] {
    return run.buffer.slice(indexAfter(run, afterSeq)).map((entry) => entry.event);
  }

  function deliverPending(run: RunState, subscriber: Subscriber): void {
    while (subscriber.active && subscriber.cursor < run.lastSeq) {
      // Events a re-entrant burst pushed out of the buffer before this listener saw them are
      // skipped: the client sees the seq jump and reloads the run.
      const pending = run.buffer[indexAfter(run, subscriber.cursor)]?.event;
      if (pending === undefined) return;
      subscriber.cursor = pending.seq;
      try {
        subscriber.listener.onEvent(pending);
      } catch (error) {
        dropFailedSubscriber(run, subscriber, error, pending.seq);
      }
    }
  }

  function hasSubscriberBehind(run: RunState): boolean {
    for (const subscriber of run.subscribers) {
      if (subscriber.cursor < run.lastSeq) return true;
    }
    return false;
  }

  function endRun(run: RunState): void {
    for (const subscriber of [...run.subscribers]) {
      removeSubscriber(run, subscriber);
      closeSubscriber(run, subscriber, "run-ended");
    }
  }

  // One drain per run at a time. A publish from inside a listener only appends, and the loop
  // already running delivers it, so every subscriber sees the same order.
  function drain(run: RunState): void {
    if (run.draining) return;
    run.draining = true;
    try {
      do {
        for (const subscriber of run.subscribers) deliverPending(run, subscriber);
      } while (hasSubscriberBehind(run));
      if (run.terminalAt !== null) endRun(run);
    } finally {
      run.draining = false;
    }
  }

  function isExpired(run: RunState, nowMs: number): boolean {
    return run.terminalAt !== null && nowMs - run.terminalAt >= limits.runRetentionAfterTerminalMs;
  }

  function evictExpiredRuns(): void {
    const nowMs = deps.clock.now().getTime();
    for (const [runId, run] of runs) {
      if (!run.draining && isExpired(run, nowMs)) runs.delete(runId);
    }
  }

  function evictEarliestFinishedRun(): boolean {
    let earliest: RunState | undefined;
    for (const run of runs.values()) {
      if (run.terminalAt === null || run.draining) continue;
      if (earliest === undefined || run.terminalAt < (earliest.terminalAt ?? Infinity)) {
        earliest = run;
      }
    }
    if (earliest === undefined) return false;
    runs.delete(earliest.runId);
    return true;
  }

  function makeRoomForNewRun(): void {
    if (runs.size < limits.maxRetainedRuns) return;
    evictExpiredRuns();
    if (runs.size < limits.maxRetainedRuns) return;
    if (!evictEarliestFinishedRun()) throw new EventBusError("run_limit");
  }

  function trimBuffer(run: RunState): void {
    // The newest event always stays, even when it alone is over the byte cap.
    while (
      run.buffer.length > 1 &&
      (run.buffer.length > limits.maxBufferedEventsPerRun ||
        run.bufferedSize > limits.maxBufferedBytesPerRun)
    ) {
      const dropped = run.buffer.shift();
      run.bufferedSize -= dropped?.size ?? 0;
    }
  }

  function findRunForPublish(input: AntonEventInput): RunState | undefined {
    const run = runs.get(input.runId);
    if (run === undefined) {
      // A late event of an evicted run must not start a phantom run at seq 1.
      if (input.type !== "run.started") {
        throw new EventBusError("invalid_event", ["type:first_event_must_be_run_started"]);
      }
      makeRoomForNewRun();
      return undefined;
    }
    // Checked before expiry: a late publish to a finished run is an error, not a new run.
    if (run.terminalAt !== null) throw new EventBusError("run_closed");
    if (run.conversationId !== input.conversationId) {
      throw new EventBusError("invalid_event", ["conversationId:mismatch"]);
    }
    return run;
  }

  function createRun(input: AntonEventInput): RunState {
    const run: RunState = {
      runId: input.runId,
      conversationId: input.conversationId,
      buffer: [],
      subscribers: new Set(),
      bufferedSize: 0,
      lastSeq: 0,
      draining: false,
      terminalAt: null,
    };
    runs.set(run.runId, run);
    return run;
  }

  function publish(rawInput: AntonEventInput): AntonEvent {
    const parsed = parseAntonEventInput(rawInput);
    if (!parsed.ok) throw new EventBusError("invalid_event", parsed.issues);
    if (closed) throw new EventBusError("bus_closed");

    const input = parsed.input;
    const existingRun = findRunForPublish(input);
    const now = deps.clock.now();
    const event = deepFreeze({
      ...input,
      seq: (existingRun?.lastSeq ?? 0) + 1,
      timestamp: now.toISOString(),
    }) as AntonEvent;

    const run = existingRun ?? createRun(input);
    const size = Buffer.byteLength(JSON.stringify(event));
    run.buffer.push({ event, size });
    run.bufferedSize += size;
    run.lastSeq = event.seq;
    if (isTerminalEvent(event)) run.terminalAt = now.getTime();
    trimBuffer(run);

    drain(run);
    return event;
  }

  function subscribe(
    runId: string,
    listener: EventListener,
    options: SubscribeOptions = {},
  ): SubscribeResult {
    if (closed) throw new EventBusError("bus_closed");
    const afterSeq = options.afterSeq ?? 0;
    // Programmer error: the SSE layer validates the header before it gets here.
    if (!isValidAfterSeq(afterSeq)) throw new EventBusError("invalid_event", ["afterSeq:invalid"]);

    evictExpiredRuns();
    const run = runs.get(runId);
    if (run === undefined) return { status: "unknown-run" };

    const oldest = oldestBufferedSeq(run);
    if (afterSeq > run.lastSeq || (oldest !== null && oldest > afterSeq + 1)) {
      return { status: "gap", firstAvailableSeq: oldest };
    }

    const replay = bufferedAfter(run, afterSeq);
    // A finished run gets no registration even when the replay is empty: nothing would close
    // it, so `runEnded` tells the caller to end its stream after the replay.
    if (run.terminalAt !== null) {
      return { status: "subscribed", replay, runEnded: true, subscription: NO_OP_SUBSCRIPTION };
    }

    // The replay already covers events that are appended but not yet delivered to others
    // (subscribe from inside a drain), so live delivery starts after the last of them.
    const subscriber: Subscriber = { listener, cursor: run.lastSeq, active: true };
    run.subscribers.add(subscriber);
    return {
      status: "subscribed",
      replay,
      runEnded: false,
      subscription: {
        unsubscribe: () => {
          removeSubscriber(run, subscriber);
        },
      },
    };
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const run of runs.values()) {
      for (const subscriber of [...run.subscribers]) {
        removeSubscriber(run, subscriber);
        closeSubscriber(run, subscriber, "bus-closed");
      }
    }
    runs.clear();
  }

  function subscriberCount(runId?: string): number {
    if (runId !== undefined) return runs.get(runId)?.subscribers.size ?? 0;
    let total = 0;
    for (const run of runs.values()) total += run.subscribers.size;
    return total;
  }

  return { publish, subscribe, close, subscriberCount };
}
