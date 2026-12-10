import type { AntonEvent } from "@anton/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  TEST_ASSISTANT_MESSAGE_ID,
  TEST_SECOND_ASSISTANT_MESSAGE_ID,
  approvalDecided,
  approvalRequired,
  assistantMessage,
  delta,
  resetEventSeq,
  runCompleted,
  runStarted,
  toolCompleted,
  toolRequested,
  toolStarted,
} from "../testing/events.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { createScriptedRun } from "../testing/scripted-run.js";
import { chatReducer, initialChatState } from "./chat-reducer.js";
import type { ChatAction, ChatState } from "./chat-types.js";
import { createFrameBatcher } from "./frame-batcher.js";
import type { FrameScheduler } from "./frame-batcher.js";
import { consumeRunEvents } from "./run-stream.js";

const FIRST = TEST_ASSISTANT_MESSAGE_ID;
const SECOND = TEST_SECOND_ASSISTANT_MESSAGE_ID;

beforeEach(() => {
  resetEventSeq();
});

/** Runs the real consumer over scripted events with a frame scheduler that never fires by itself. */
async function consume(events: readonly AntonEvent[]) {
  const run = createScriptedRun();
  events.forEach((event) => {
    run.push(event);
  });
  // A script without a terminal event ends here instead of waiting for one.
  run.end();
  const actions: ChatAction[] = [];
  let state: ChatState = chatReducer(initialChatState, {
    type: "runAccepted",
    runId: events[0]?.runId ?? "",
  });
  const dispatch = (action: ChatAction): void => {
    actions.push(action);
    state = chatReducer(state, action);
  };
  const frames = new Set<() => void>();
  const schedule: FrameScheduler = (callback) => {
    frames.add(callback);
    return () => frames.delete(callback);
  };
  const batcher = createFrameBatcher((text) => {
    dispatch({ type: "deltaFlushed", text });
  }, schedule);
  const api = createFakeApiClient(undefined, {
    streamRunEvents: (runId, options) => run.stream(runId, options),
  });
  const outcome = await consumeRunEvents({
    api,
    runId: events[0]?.runId ?? "",
    signal: new AbortController().signal,
    batcher,
    dispatch,
    onEvent: () => undefined,
  });
  return { outcome, actions, state: () => state, pendingFrames: () => frames.size };
}

describe("consumeRunEvents over a run with tool rounds", () => {
  function twoRounds(): AntonEvent[] {
    return [
      runStarted(),
      delta("Let "),
      delta("me "),
      delta("check."),
      assistantMessage("Let me check."),
      toolRequested(),
      toolStarted(),
      toolCompleted(),
      delta("Do", { messageId: SECOND }),
      delta("ne", { messageId: SECOND }),
      delta(".", { messageId: SECOND }),
      assistantMessage("Done.", { messageId: SECOND }),
      runCompleted({ messageId: SECOND }),
    ];
  }

  it("ends with two settled assistant messages in order and a completed run", async () => {
    const { outcome, state } = await consume(twoRounds());

    expect(outcome).toBe("terminal");
    expect(state().messages.map((message) => [message.key, message.status, message.text])).toEqual([
      [FIRST, "complete", "Let me check."],
      [SECOND, "complete", "Done."],
    ]);
    expect(state().run.status).toBe("completed");
  });

  it("flushes round 1 text before the first delta of round 2 opens its message", async () => {
    // No assistant.message for round 1 here: only the change of messageId may flush its text.
    const events = [
      runStarted(),
      delta("Let "),
      delta("me"),
      delta(" check"),
      delta("Do", { messageId: SECOND }),
    ];

    const { actions, state, pendingFrames } = await consume(events);

    const flushedBeforeRoundTwo = actions.findIndex(
      (action) => action.type === "deltaFlushed" && action.text === "me check",
    );
    const roundTwoOpened = actions.findIndex(
      (action) =>
        action.type === "streamEvent" &&
        action.event.type === "assistant.delta" &&
        action.event.payload.messageId === SECOND,
    );
    expect(flushedBeforeRoundTwo).toBeGreaterThan(-1);
    expect(flushedBeforeRoundTwo).toBeLessThan(roundTwoOpened);
    expect(state().messages.map((message) => [message.key, message.text])).toEqual([
      [FIRST, "Let me check"],
      [SECOND, "Do"],
    ]);
    expect(pendingFrames()).toBe(0);
  });

  it("never puts round 1 text into round 2 or the other way round", async () => {
    const { state } = await consume([
      runStarted(),
      delta("A"),
      delta("B"),
      delta("C", { messageId: SECOND }),
      delta("D", { messageId: SECOND }),
    ]);

    expect(state().messages.map((message) => message.text)).toEqual(["AB", "CD"]);
  });

  it("applies tool events at once and in order between the two rounds", async () => {
    const { actions } = await consume(twoRounds());

    const eventTypes = actions.flatMap((action) =>
      action.type === "streamEvent" ? [action.event.type] : [],
    );
    expect(eventTypes).toEqual([
      "run.started",
      "assistant.delta",
      "assistant.message",
      "tool.requested",
      "tool.started",
      "tool.completed",
      "assistant.delta",
      "assistant.message",
      "run.completed",
    ]);
  });
});

describe("consumeRunEvents around a pause", () => {
  it("approval.required then a close without a terminal event leaves the run waiting, not failed", async () => {
    const { outcome, state } = await consume([
      runStarted(),
      assistantMessage("Saving."),
      toolRequested(),
      toolStarted(),
      approvalRequired(),
    ]);

    expect(outcome).toBe("ended");
    expect(state().run.status).toBe("awaiting_approval");
    expect(state().run.error).toBeNull();
  });

  it("applies the approval events and still skips what this build does not know", async () => {
    const unknown = { ...runStarted(), type: "future.event" } as unknown as AntonEvent;
    const { state } = await consume([
      runStarted(),
      toolRequested(),
      toolStarted(),
      approvalRequired(),
      approvalDecided(),
      toolCompleted(),
      delta("Done."),
      assistantMessage("Done.", { messageId: SECOND }),
      runCompleted({ messageId: SECOND }),
      unknown,
    ]);

    expect(state().run.status).toBe("completed");
  });
});
