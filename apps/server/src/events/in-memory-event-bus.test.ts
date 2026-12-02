import { EventBusError } from "@anton/domain";
import type { AntonEvent, SubscribeResult } from "@anton/domain";
import type { EventBusLimits } from "./event-bus-limits.js";
import { describe, expect, it } from "vitest";
import {
  ManualClock,
  completedInput,
  deltaInput,
  recordingListener,
  startedInput,
} from "./event-bus.test-support.js";
import { DEFAULT_EVENT_BUS_LIMITS } from "./event-bus-limits.js";
import { createInMemoryEventBus } from "./in-memory-event-bus.js";

function createBus(limits?: Partial<EventBusLimits>) {
  const clock = new ManualClock();
  const listenerErrors: unknown[] = [];
  const bus = createInMemoryEventBus({
    clock,
    onListenerError: (error) => listenerErrors.push(error),
    ...(limits === undefined ? {} : { limits }),
  });
  return { bus, clock, listenerErrors };
}

function replayOf(result: SubscribeResult): readonly AntonEvent[] {
  if (result.status !== "subscribed") throw new Error(`expected subscribed, got ${result.status}`);
  return result.replay;
}

function replaySeqs(result: SubscribeResult): number[] {
  return replayOf(result).map((event) => event.seq);
}

function jsonBytes(event: AntonEvent): number {
  return Buffer.byteLength(JSON.stringify(event));
}

function startedRunWithDelta(text: string): AntonEvent {
  const { bus } = createBus();
  bus.publish(startedInput("run_A"));
  return bus.publish(deltaInput("run_A", text));
}

function catchBusError(action: () => unknown): EventBusError {
  try {
    action();
  } catch (error) {
    if (error instanceof EventBusError) return error;
    throw error;
  }
  throw new Error("expected EventBusError");
}

describe("limits", () => {
  it("has the documented defaults", () => {
    expect(DEFAULT_EVENT_BUS_LIMITS).toEqual({
      maxBufferedEventsPerRun: 8_192,
      maxBufferedBytesPerRun: 1_048_576,
      runRetentionAfterTerminalMs: 300_000,
      maxRetainedRuns: 50,
    });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s", (value) => {
    expect(() => createBus({ maxRetainedRuns: value })).toThrow(
      "Event bus limit maxRetainedRuns must be a positive integer.",
    );
  });
});

describe("publish", () => {
  it("numbers events per run from 1 without gaps, across interleaved runs", () => {
    const { bus } = createBus();

    const seqs = [
      bus.publish(startedInput("run_A")).seq,
      bus.publish(startedInput("run_B")).seq,
      bus.publish(deltaInput("run_A")).seq,
      bus.publish(deltaInput("run_B")).seq,
      bus.publish(deltaInput("run_A")).seq,
      bus.publish(completedInput("run_B")).seq,
    ];

    expect(seqs).toEqual([1, 1, 2, 2, 3, 3]);
  });

  it("stamps the timestamp from the clock", () => {
    const { bus, clock } = createBus();
    clock.advance(1_500);

    expect(bus.publish(startedInput("run_A")).timestamp).toBe("2026-01-02T03:04:06.500Z");
  });

  it("rejects invalid input without buffering it or using a seq", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const marker = "SECRET-MARKER-9f3a";
    const invalid = { ...deltaInput("run_A", marker), version: 2 } as unknown as Parameters<
      typeof bus.publish
    >[0];

    const error = catchBusError(() => bus.publish(invalid));

    expect(error.code).toBe("invalid_event");
    expect(error.issues.length).toBeGreaterThan(0);
    expect(JSON.stringify([error.message, error.issues])).not.toContain(marker);
    expect(bus.publish(deltaInput("run_A")).seq).toBe(2);
    expect(replaySeqs(bus.subscribe("run_A", recordingListener()))).toEqual([1, 2]);
  });

  it.each([
    ["assistant.delta", deltaInput("run_A")],
    ["run.completed", completedInput("run_A")],
  ])("rejects a new run whose first event is %s", (_type, input) => {
    const { bus } = createBus();

    const error = catchBusError(() => bus.publish(input));

    expect(error.code).toBe("invalid_event");
    expect(error.issues).toEqual(["type:first_event_must_be_run_started"]);
    expect(bus.subscribe("run_A", recordingListener())).toEqual({ status: "unknown-run" });
    expect(bus.publish(startedInput("run_A")).seq).toBe(1);
  });

  it("does not let a late delta recreate a run that was evicted", () => {
    const { bus } = createBus({ maxRetainedRuns: 1 });
    bus.publish(startedInput("run_A"));
    bus.publish(completedInput("run_A"));
    bus.publish(startedInput("run_B"));

    expect(catchBusError(() => bus.publish(deltaInput("run_A"))).code).toBe("invalid_event");
    expect(bus.subscribe("run_A", recordingListener())).toEqual({ status: "unknown-run" });
  });

  it("rejects an event after the terminal one", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(completedInput("run_A"));

    expect(catchBusError(() => bus.publish(deltaInput("run_A"))).code).toBe("run_closed");
  });

  it("rejects an event whose conversation differs from the run's first event", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));

    const error = catchBusError(() => bus.publish(deltaInput("run_A", "x", "conv_01OTHER")));

    expect(error.code).toBe("invalid_event");
    expect(error.issues).toEqual(["conversationId:mismatch"]);
    expect(bus.publish(deltaInput("run_A")).seq).toBe(2);
  });

  it("returns an event that cannot be changed", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const event = bus.publish(deltaInput("run_A", "hello"));

    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.payload)).toBe(true);
    const mutate = () => {
      (event as { seq: number }).seq = 99;
    };
    expect(mutate).toThrow(TypeError);
    expect(replayOf(bus.subscribe("run_A", recordingListener()))[1]?.seq).toBe(2);
  });

  it("does not let the producer change a buffered event through its input", () => {
    const { bus } = createBus();
    const input = deltaInput("run_A", "before");
    bus.publish(startedInput("run_A"));
    bus.publish(input);
    (input.payload as { text: string }).text = "after";

    const result = bus.subscribe("run_A", recordingListener(), { afterSeq: 1 });

    expect(replayOf(result)[0]?.payload).toEqual({
      messageId: "msg_01ASSISTANT",
      text: "before",
    });
  });
});

describe("subscribe and replay", () => {
  function busWithThreeEvents() {
    const context = createBus();
    context.bus.publish(startedInput("run_A"));
    context.bus.publish(deltaInput("run_A"));
    context.bus.publish(deltaInput("run_A"));
    return context;
  }

  it.each([
    { afterSeq: 0, expected: [1, 2, 3] },
    { afterSeq: 1, expected: [2, 3] },
    { afterSeq: 3, expected: [] },
  ])("replays events after $afterSeq", ({ afterSeq, expected }) => {
    const { bus } = busWithThreeEvents();

    const result = bus.subscribe("run_A", recordingListener(), { afterSeq });

    expect(replaySeqs(result)).toEqual(expected);
  });

  it("returns a replay array the caller can change without touching the buffer", () => {
    const { bus } = busWithThreeEvents();
    const first = bus.subscribe("run_A", recordingListener());
    (replayOf(first) as unknown[]).length = 0;

    const second = bus.subscribe("run_A", recordingListener());

    expect(replayOf(second)).toHaveLength(3);
  });

  it("delivers live events after the replay, in order", () => {
    const { bus } = busWithThreeEvents();
    const listener = recordingListener();
    bus.subscribe("run_A", listener, { afterSeq: 1 });

    bus.publish(deltaInput("run_A"));
    bus.publish(deltaInput("run_A"));

    expect(listener.seqs()).toEqual([4, 5]);
  });

  it("delivers events published after subscribing to an empty replay", () => {
    const { bus } = busWithThreeEvents();
    const listener = recordingListener();
    bus.subscribe("run_A", listener, { afterSeq: 3 });

    bus.publish(deltaInput("run_A"));

    expect(listener.seqs()).toEqual([4]);
  });

  it("reports an unknown run before its first event", () => {
    const { bus } = createBus();

    expect(bus.subscribe("run_A", recordingListener())).toEqual({ status: "unknown-run" });
  });

  it("reports a gap when afterSeq is ahead of the run", () => {
    const { bus } = busWithThreeEvents();

    expect(bus.subscribe("run_A", recordingListener(), { afterSeq: 4 })).toEqual({
      status: "gap",
      firstAvailableSeq: 1,
    });
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "throws for an invalid afterSeq %s",
    (afterSeq) => {
      const { bus } = busWithThreeEvents();

      const error = catchBusError(() => bus.subscribe("run_A", recordingListener(), { afterSeq }));

      expect(error.code).toBe("invalid_event");
      expect(error.issues).toEqual(["afterSeq:invalid"]);
    },
  );

  it("reports a gap when the event cap dropped events the client needs", () => {
    const { bus } = createBus({ maxBufferedEventsPerRun: 3 });
    bus.publish(startedInput("run_A"));
    for (let index = 0; index < 4; index += 1) bus.publish(deltaInput("run_A"));

    expect(bus.subscribe("run_A", recordingListener(), { afterSeq: 1 })).toEqual({
      status: "gap",
      firstAvailableSeq: 3,
    });
    const caughtUp = bus.subscribe("run_A", recordingListener(), { afterSeq: 2 });
    expect(replaySeqs(caughtUp)).toEqual([3, 4, 5]);
  });

  it("reports a gap when the byte cap dropped events the client needs", () => {
    const eventSize = jsonBytes(startedRunWithDelta("a".repeat(100)));
    const { bus } = createBus({ maxBufferedBytesPerRun: eventSize * 2 + 1 });
    bus.publish(startedInput("run_A"));
    for (let index = 0; index < 4; index += 1) bus.publish(deltaInput("run_A", "a".repeat(100)));

    expect(bus.subscribe("run_A", recordingListener(), { afterSeq: 0 })).toEqual({
      status: "gap",
      firstAvailableSeq: 4,
    });
  });

  it.each([
    ["CJK", "\u5b57".repeat(100)],
    ["astral", "\u{1F600}".repeat(100)],
  ])("counts UTF-8 bytes, not characters, against the byte cap (%s)", (_name, text) => {
    const probe = startedRunWithDelta(text);
    const eventBytes = jsonBytes(probe);
    const eventChars = JSON.stringify(probe).length;
    expect(eventBytes).toBeGreaterThan(eventChars);
    const { bus } = createBus({ maxBufferedBytesPerRun: eventBytes * 2 + 1 });
    bus.publish(startedInput("run_A"));
    for (let index = 0; index < 4; index += 1) bus.publish(deltaInput("run_A", text));

    expect(replaySeqs(bus.subscribe("run_A", recordingListener(), { afterSeq: 3 }))).toEqual([
      4, 5,
    ]);
    expect(bus.subscribe("run_A", recordingListener(), { afterSeq: 2 })).toEqual({
      status: "gap",
      firstAvailableSeq: 4,
    });
  });

  it("keeps a single event larger than the byte cap and drops the older ones", () => {
    const { bus } = createBus({ maxBufferedBytesPerRun: 500 });
    bus.publish(startedInput("run_A"));

    bus.publish(deltaInput("run_A", "b".repeat(2_000)));

    const result = bus.subscribe("run_A", recordingListener(), { afterSeq: 1 });
    expect(replaySeqs(result)).toEqual([2]);
    expect(bus.subscribe("run_A", recordingListener(), { afterSeq: 0 })).toEqual({
      status: "gap",
      firstAvailableSeq: 2,
    });
  });

  it("replays an oversized newest event, then drops it when the next one arrives", () => {
    const { bus } = createBus({ maxBufferedBytesPerRun: 500 });
    bus.publish(startedInput("run_A"));
    bus.publish(deltaInput("run_A", "b".repeat(2_000)));
    bus.publish(deltaInput("run_A", "c"));

    const result = bus.subscribe("run_A", recordingListener(), { afterSeq: 2 });

    expect(replaySeqs(result)).toEqual([3]);
  });
});

describe("retention", () => {
  it("forgets a finished run after the retention time, on the next subscribe", () => {
    const { bus, clock } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(completedInput("run_A"));
    clock.advance(DEFAULT_EVENT_BUS_LIMITS.runRetentionAfterTerminalMs - 1);
    expect(bus.subscribe("run_A", recordingListener()).status).toBe("subscribed");

    clock.advance(1);

    expect(bus.subscribe("run_A", recordingListener())).toEqual({ status: "unknown-run" });
  });

  it("never expires a live run", () => {
    const { bus, clock } = createBus();
    bus.publish(startedInput("run_A"));
    clock.advance(DEFAULT_EVENT_BUS_LIMITS.runRetentionAfterTerminalMs * 10);

    expect(bus.subscribe("run_A", recordingListener()).status).toBe("subscribed");
  });

  it("evicts the earliest-finished run first when the run limit is reached", () => {
    const { bus, clock } = createBus({ maxRetainedRuns: 3 });
    for (const runId of ["run_A", "run_B", "run_C"]) bus.publish(startedInput(runId));
    bus.publish(completedInput("run_C"));
    clock.advance(1);
    bus.publish(completedInput("run_B"));

    bus.publish(startedInput("run_D"));

    // C finished before B although B was created first, so C goes first.
    expect(bus.subscribe("run_C", recordingListener())).toEqual({ status: "unknown-run" });
    expect(bus.subscribe("run_B", recordingListener()).status).toBe("subscribed");
    expect(bus.subscribe("run_A", recordingListener()).status).toBe("subscribed");
  });

  it("evicts an expired finished run before a younger finished one", () => {
    const { bus, clock } = createBus({ maxRetainedRuns: 2 });
    bus.publish(startedInput("run_A"));
    bus.publish(startedInput("run_B"));
    bus.publish(completedInput("run_B"));
    clock.advance(DEFAULT_EVENT_BUS_LIMITS.runRetentionAfterTerminalMs);
    bus.publish(completedInput("run_A"));

    bus.publish(startedInput("run_C"));

    expect(bus.subscribe("run_B", recordingListener())).toEqual({ status: "unknown-run" });
    expect(bus.subscribe("run_A", recordingListener()).status).toBe("subscribed");
  });

  it("throws run_limit when every retained run is live, and keeps them", () => {
    const { bus } = createBus({ maxRetainedRuns: 2 });
    bus.publish(startedInput("run_A"));
    bus.publish(startedInput("run_B"));

    expect(catchBusError(() => bus.publish(startedInput("run_C"))).code).toBe("run_limit");

    expect(bus.publish(deltaInput("run_A")).seq).toBe(2);
    expect(bus.subscribe("run_C", recordingListener())).toEqual({ status: "unknown-run" });
  });
});
