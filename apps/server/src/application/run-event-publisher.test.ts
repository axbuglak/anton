import { EventBusError } from "@anton/domain";
import type { AntonEvent } from "@anton/domain";
import { MAX_DELTA_TEXT_LENGTH, safeRunError } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../events/event-bus.test-support.js";
import { createInMemoryEventBus } from "../events/in-memory-event-bus.js";
import { createRunPublisher } from "./run-event-publisher.js";

const IDS = { runId: "run_A", conversationId: "conv_A" };
const MESSAGE_ID = "msg_B";

function setup() {
  const bus = createInMemoryEventBus({
    clock: new ManualClock(),
    onListenerError: () => undefined,
  });
  // A run is unknown to the bus until `run.started`, so events are read back from the replay.
  const events = (): readonly AntonEvent[] => replay(bus);
  return { bus, events, publisher: createRunPublisher(bus, IDS) };
}

function replay(bus: ReturnType<typeof createInMemoryEventBus>): readonly AntonEvent[] {
  const result = bus.subscribe("run_A", { onEvent: () => undefined, onClose: () => undefined });
  if (result.status !== "subscribed") throw new Error(result.status);
  return result.replay;
}

describe("createRunPublisher", () => {
  it("builds each event type with the run envelope", () => {
    const { bus, publisher } = setup();
    const usage = { inputTokens: 4, outputTokens: 5 };

    publisher.started("msg_U");
    publisher.delta(MESSAGE_ID, "Hi");
    publisher.assistantMessage(MESSAGE_ID, "Hi");
    publisher.completed(MESSAGE_ID, "stop", usage);

    expect(
      replay(bus).map(({ type, runId, conversationId, version, payload }) => ({
        type,
        runId,
        conversationId,
        version,
        payload,
      })),
    ).toEqual([
      {
        type: "run.started",
        runId: "run_A",
        conversationId: "conv_A",
        version: 1,
        payload: { userMessageId: "msg_U" },
      },
      {
        type: "assistant.delta",
        runId: "run_A",
        conversationId: "conv_A",
        version: 1,
        payload: { messageId: "msg_B", text: "Hi" },
      },
      {
        type: "assistant.message",
        runId: "run_A",
        conversationId: "conv_A",
        version: 1,
        payload: { messageId: "msg_B", text: "Hi" },
      },
      {
        type: "run.completed",
        runId: "run_A",
        conversationId: "conv_A",
        version: 1,
        payload: { messageId: "msg_B", finishReason: "stop", usage },
      },
    ]);
  });

  it("builds failed and cancelled events", () => {
    const failedRun = setup();
    failedRun.publisher.started("msg_U");
    failedRun.publisher.failed(MESSAGE_ID, safeRunError("timeout", true));
    const cancelledRun = setup();
    cancelledRun.publisher.started("msg_U");
    cancelledRun.publisher.cancelled(MESSAGE_ID);

    expect(failedRun.events().at(-1)?.payload).toEqual({
      messageId: "msg_B",
      error: safeRunError("timeout", true),
    });
    expect(cancelledRun.events().at(-1)?.payload).toEqual({ messageId: "msg_B" });
  });

  it("splits a long text into deltas of at most the schema limit, in order", () => {
    const { events, publisher } = setup();
    const text = "a".repeat(MAX_DELTA_TEXT_LENGTH * 2 + 10);
    publisher.started("msg_U");

    publisher.delta(MESSAGE_ID, text);

    const pieces = events().flatMap((event) =>
      event.type === "assistant.delta" ? [event.payload.text] : [],
    );
    expect(pieces).toHaveLength(3);
    expect(pieces.every((piece) => piece.length <= MAX_DELTA_TEXT_LENGTH)).toBe(true);
    expect(pieces.join("")).toBe(text);
  });

  it("reports each piece after it was published, and stops at the first refusal", () => {
    const { bus, publisher } = setup();
    publisher.started("msg_U");
    // The second delta of the run is refused by a bus that cannot take more events.
    let accepted = 0;
    const refusing = createRunPublisher(
      {
        publish: (input) => {
          accepted += 1;
          if (accepted > 2) throw new EventBusError("run_limit");
          return bus.publish(input);
        },
        subscribe: (runId, listener, options) => bus.subscribe(runId, listener, options),
      },
      IDS,
    );
    const published: string[] = [];

    expect(() => {
      refusing.delta(MESSAGE_ID, "a".repeat(MAX_DELTA_TEXT_LENGTH * 3), (piece) =>
        published.push(piece),
      );
    }).toThrow(EventBusError);

    expect(published).toEqual([
      "a".repeat(MAX_DELTA_TEXT_LENGTH),
      "a".repeat(MAX_DELTA_TEXT_LENGTH),
    ]);
  });

  it("skips empty text", () => {
    const { events, publisher } = setup();
    publisher.started("msg_U");

    publisher.delta(MESSAGE_ID, "");

    expect(events().map((event) => event.type)).toEqual(["run.started"]);
  });

  it("builds the tool events with facts only", () => {
    const { events, publisher } = setup();
    publisher.started("msg_U");

    publisher.toolRequested({ messageId: MESSAGE_ID, callOrdinal: 1, toolId: "test.echo" });
    publisher.toolStarted({ callOrdinal: 1, toolId: "test.echo" });
    publisher.toolCompleted({
      callOrdinal: 1,
      toolId: "test.echo",
      executionId: "exec_01ABC",
      durationMs: 3,
      outcome: { status: "succeeded", resultChars: 5, truncated: false },
    });
    publisher.toolRequested({ messageId: MESSAGE_ID, callOrdinal: 2, toolId: null });

    expect(events().map((event) => event.type)).toEqual([
      "run.started",
      "tool.requested",
      "tool.started",
      "tool.completed",
      "tool.requested",
    ]);
    expect(events().at(-1)?.payload).toEqual({
      messageId: MESSAGE_ID,
      callOrdinal: 2,
      toolId: null,
    });
  });

  it("refuses a tool event with a malformed id", () => {
    const { publisher } = setup();
    publisher.started("msg_U");

    expect(() => {
      publisher.toolStarted({ callOrdinal: 1, toolId: "Not A Tool Id" });
    }).toThrow(EventBusError);
  });

  it("throws EventBusError when the bus refuses, for example after the terminal event", () => {
    const { publisher } = setup();
    publisher.started("msg_U");
    publisher.cancelled(MESSAGE_ID);

    expect(() => {
      publisher.delta(MESSAGE_ID, "late");
    }).toThrow(EventBusError);
  });
});
