import type { AntonEvent, AntonEventInput, SubscribeResult } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  ManualClock,
  completedInput,
  deltaInput,
  recordingListener,
  startedInput,
} from "./event-bus.test-support.js";
import type { EventBusLimits } from "./event-bus-limits.js";
import { createInMemoryEventBus } from "./in-memory-event-bus.js";

const RUN_ID = "run_A";
const ENVELOPE = { version: 1, runId: RUN_ID, conversationId: "conv_01ABC" } as const;

const requested: AntonEventInput = {
  ...ENVELOPE,
  type: "tool.requested",
  payload: { messageId: "msg_01ASSISTANT", callOrdinal: 1, toolId: "echo" },
};
const started: AntonEventInput = {
  ...ENVELOPE,
  type: "tool.started",
  payload: { callOrdinal: 1, toolId: "echo" },
};
const toolCompleted: AntonEventInput = {
  ...ENVELOPE,
  type: "tool.completed",
  payload: {
    callOrdinal: 1,
    toolId: "echo",
    executionId: "exec_01ABC",
    durationMs: 3,
    outcome: { status: "succeeded", resultChars: 4, truncated: false },
  },
};

function createBus(limits?: Partial<EventBusLimits>) {
  return createInMemoryEventBus({
    clock: new ManualClock(),
    onListenerError: (error) => {
      throw error;
    },
    ...(limits === undefined ? {} : { limits }),
  });
}

function replayOf(result: SubscribeResult): readonly AntonEvent[] {
  if (result.status !== "subscribed") throw new Error(`expected subscribed, got ${result.status}`);
  return result.replay;
}

const jsonBytes = (event: AntonEvent): number => Buffer.byteLength(JSON.stringify(event));

describe("event bus with tool events", () => {
  it("numbers tool events in the run's sequence and replays them in order", () => {
    const bus = createBus();
    const published = [
      startedInput(RUN_ID),
      deltaInput(RUN_ID, "Let me check."),
      requested,
      started,
      toolCompleted,
      completedInput(RUN_ID),
    ].map((input) => bus.publish(input));

    const replay = replayOf(bus.subscribe(RUN_ID, recordingListener(), { afterSeq: 0 }));

    expect(replay.map((event) => [event.seq, event.type])).toEqual([
      [1, "run.started"],
      [2, "assistant.delta"],
      [3, "tool.requested"],
      [4, "tool.started"],
      [5, "tool.completed"],
      [6, "run.completed"],
    ]);
    expect(replay).toEqual(published);
  });

  it("resumes after a tool event without a gap or a duplicate", () => {
    const bus = createBus();
    [startedInput(RUN_ID), requested, started, toolCompleted].forEach((input) =>
      bus.publish(input),
    );

    const replay = replayOf(bus.subscribe(RUN_ID, recordingListener(), { afterSeq: 3 }));

    expect(replay.map((event) => event.type)).toEqual(["tool.completed"]);
  });

  it("does not end the run on a tool event", () => {
    const bus = createBus();
    const listener = recordingListener();
    bus.publish(startedInput(RUN_ID));
    bus.subscribe(RUN_ID, listener, { afterSeq: 0 });

    [requested, started, toolCompleted].forEach((input) => bus.publish(input));

    expect(listener.seqs()).toEqual([2, 3, 4]);
    expect(listener.closes).toEqual([]);
  });

  it("counts the JSON bytes of a tool event against the byte cap", () => {
    const probe = createBus();
    probe.publish(startedInput(RUN_ID));
    const requestedBytes = jsonBytes(probe.publish(requested));
    // Room for exactly two events of this size: the third publish must evict the oldest.
    const bus = createBus({ maxBufferedBytesPerRun: requestedBytes * 2 + 1 });

    bus.publish(startedInput(RUN_ID));
    bus.publish(requested);
    bus.publish({ ...requested, payload: { ...requested.payload, callOrdinal: 2 } });

    expect(bus.subscribe(RUN_ID, recordingListener(), { afterSeq: 0 })).toEqual({
      status: "gap",
      firstAvailableSeq: 2,
    });
    expect(
      replayOf(bus.subscribe(RUN_ID, recordingListener(), { afterSeq: 1 })).map(
        (event) => event.seq,
      ),
    ).toEqual([2, 3]);
  });

  it("refuses a malformed tool event and keeps the sequence intact", () => {
    const bus = createBus();
    bus.publish(startedInput(RUN_ID));
    const bad = { ...requested, payload: { ...requested.payload, callOrdinal: 0 } };

    expect(() => bus.publish(bad as AntonEventInput)).toThrow();

    expect(bus.publish(requested).seq).toBe(2);
  });
});
