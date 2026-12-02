import type { AntonEvent, AntonEventInput } from "./events.js";

export type EventStreamCloseReason = "run-ended" | "bus-closed" | "listener-failed";

/**
 * Observer of one run. Both methods run on the publisher's call stack, so they must be
 * non-blocking: queue the work and return. A listener that throws is dropped with
 * `listener-failed`, and the other listeners are unaffected.
 */
export interface EventListener {
  onEvent(event: AntonEvent): void;
  onClose(reason: EventStreamCloseReason): void;
}

export interface Subscription {
  unsubscribe(): void;
}

/**
 * - `subscribed`: `replay` holds the buffered events after `afterSeq`, then live events
 *   follow with no gap and no duplicate. `runEnded` is true when the run already reached its
 *   terminal event, whether or not the replay contains it. Then the listener is never registered
 *   and `onClose` is not called, so the caller ends its own stream after the replay.
 * - `unknown-run`: the run was never published or its buffer was evicted.
 * - `gap`: events after `afterSeq` were dropped from the buffer. The client must reload the
 *   run from the durable store. `firstAvailableSeq` is null when nothing is buffered.
 */
export type SubscribeResult =
  | {
      status: "subscribed";
      replay: readonly AntonEvent[];
      runEnded: boolean;
      subscription: Subscription;
    }
  | { status: "unknown-run" }
  | { status: "gap"; firstAvailableSeq: number | null };

export interface SubscribeOptions {
  /** The last `seq` the client has seen, from `Last-Event-ID`. */
  afterSeq?: number;
}

/** Observer pattern: producers publish, transports subscribe, neither knows the other. */
export interface EventBus {
  /** Assigns `seq` and `timestamp`, validates, buffers and fans out. Throws `EventBusError`. */
  publish(input: AntonEventInput): AntonEvent;
  subscribe(runId: string, listener: EventListener, options?: SubscribeOptions): SubscribeResult;
}

export type EventBusErrorCode = "invalid_event" | "run_closed" | "run_limit" | "bus_closed";

// Errors get logged and an event can hold message text. So the text is fixed per code.
const FIXED_MESSAGES: Record<EventBusErrorCode, string> = {
  invalid_event: "The event is not valid.",
  run_closed: "The run already ended, so no more events are accepted.",
  run_limit: "Too many runs are buffered.",
  bus_closed: "The event bus is closed.",
};

// An issue is a schema path and a failure code such as `payload.text:too_big`. The shape
// check keeps any value taken from the event out of logs.
const SAFE_ISSUE_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_ISSUES = 20;

export class EventBusError extends Error {
  readonly code: EventBusErrorCode;
  readonly issues: readonly string[];

  constructor(code: EventBusErrorCode, issues: readonly string[] = []) {
    super(FIXED_MESSAGES[code]);
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
    this.issues = issues.filter((issue) => SAFE_ISSUE_PATTERN.test(issue)).slice(0, MAX_ISSUES);
  }
}
