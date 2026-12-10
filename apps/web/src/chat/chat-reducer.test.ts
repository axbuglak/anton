import { MAX_ASSISTANT_TEXT_LENGTH } from "@anton/shared";
import type { AntonEvent } from "@anton/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  TEST_ASSISTANT_MESSAGE_ID,
  approvalDecided,
  approvalRequired,
  TEST_RUN_ID,
  TEST_SECOND_ASSISTANT_MESSAGE_ID,
  TEST_USER_MESSAGE_ID,
  assistantMessage,
  delta,
  resetEventSeq,
  runCancelled,
  runCompleted,
  runFailed,
  runStarted,
  toolCompleted,
  toolRequested,
  toolStarted,
} from "../testing/events.js";
import { chatReducer, initialChatState } from "./chat-reducer.js";
import type { ChatAction, ChatError, ChatMessage, ChatState } from "./chat-types.js";

const LOCAL_KEY = "local_1";

function reduce(actions: readonly ChatAction[], start: ChatState = initialChatState): ChatState {
  return actions.reduce(chatReducer, start);
}

function event(value: AntonEvent): ChatAction {
  return { type: "streamEvent", event: value };
}

/** A send that the server accepted: the state every stream test starts from. */
function acceptedState(text = "Hi"): ChatState {
  return reduce([
    { type: "sendStarted", localKey: LOCAL_KEY, text },
    { type: "runAccepted", runId: TEST_RUN_ID },
  ]);
}

function messageByKey(state: ChatState, key: string): ChatMessage | undefined {
  return state.messages.find((message) => message.key === key);
}

beforeEach(() => {
  resetEventSeq();
});

describe("send lifecycle", () => {
  it("adds an optimistic user message and enters sending", () => {
    const state = reduce([{ type: "sendStarted", localKey: LOCAL_KEY, text: "Hi" }]);

    expect(state.run).toMatchObject({ status: "sending", lastSentText: "Hi", runId: null });
    expect(state.messages).toEqual([
      { key: LOCAL_KEY, id: null, role: "user", status: "sending", text: "Hi" },
    ]);
  });

  it("shows streaming as soon as the run is accepted", () => {
    const state = acceptedState();

    expect(state.run).toMatchObject({ status: "streaming", runId: TEST_RUN_ID, lastSeq: 0 });
    expect(state.messages[0]?.status).toBe("complete");
  });

  it("removes the optimistic message on rejection, shows the error and goes idle", () => {
    const error: ChatError = { code: "network", message: "Offline", retryable: true };
    const state = reduce([
      { type: "sendStarted", localKey: LOCAL_KEY, text: "Hi" },
      { type: "sendRejected", error },
    ]);

    expect(state.messages).toEqual([]);
    expect(state.run).toMatchObject({ status: "idle", error, lastSentText: "Hi" });
  });

  it("keeps the key of the optimistic message when the server names it", () => {
    const state = reduce([event(runStarted())], acceptedState());

    expect(state.messages).toEqual([
      { key: LOCAL_KEY, id: TEST_USER_MESSAGE_ID, role: "user", status: "complete", text: "Hi" },
    ]);
  });

  it("clears the previous error when a new send starts", () => {
    const failed = reduce([event(runStarted()), event(runFailed())], acceptedState());
    const state = reduce([{ type: "sendStarted", localKey: "local_2", text: "Again" }], failed);

    expect(state.run.error).toBeNull();
    expect(state.run.status).toBe("sending");
  });
});

describe("history", () => {
  const loaded: ChatMessage[] = [
    { key: "msg_1", id: "msg_1", role: "user", status: "complete", text: "Q" },
    { key: "msg_2", id: "msg_2", role: "assistant", status: "complete", text: "A" },
  ];

  it("replaces the list, so a reload leaves no duplicates", () => {
    const first = reduce([{ type: "historyLoaded", messages: loaded, trimmed: false }]);
    const second = reduce([{ type: "historyLoaded", messages: loaded, trimmed: true }], first);

    expect(second.messages).toEqual(loaded);
    expect(second.historyTrimmed).toBe(true);
  });

  it("drops the local message, the run and the error but remembers the last text", () => {
    const state = reduce(
      [{ type: "historyLoaded", messages: loaded, trimmed: false }],
      acceptedState("Hi"),
    );

    expect(state.run).toMatchObject({
      status: "idle",
      runId: null,
      lastSeq: 0,
      error: null,
      lastSentText: "Hi",
    });
  });
});

describe("streaming", () => {
  it("creates the assistant message on the first delta and appends the next", () => {
    const state = reduce(
      [event(runStarted()), event(delta("Hel")), event(delta("lo"))],
      acceptedState(),
    );

    const assistant = messageByKey(state, TEST_ASSISTANT_MESSAGE_ID);
    expect(assistant).toMatchObject({ role: "assistant", status: "streaming", text: "Hello" });
    expect(state.run.assistantKey).toBe(TEST_ASSISTANT_MESSAGE_ID);
  });

  it("appends batched text after the first delta", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(delta("Hel")),
        { type: "deltaFlushed", text: "lo wor" },
        { type: "deltaFlushed", text: "ld" },
      ],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe("Hello world");
  });

  it("ignores batched text when no assistant message exists yet", () => {
    const state = reduce([{ type: "deltaFlushed", text: "x" }], acceptedState());
    expect(state.messages).toHaveLength(1);
  });

  it("caps the assistant text at the shared maximum", () => {
    const big = "a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 2);
    const state = reduce(
      [event(runStarted()), event(delta(big)), { type: "deltaFlushed", text: "bcdef" }],
      acceptedState(),
    );

    const text = messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text ?? "";
    expect(text).toHaveLength(MAX_ASSISTANT_TEXT_LENGTH);
    expect(text.endsWith("abc")).toBe(true);
  });

  it("caps a first delta that is already too long", () => {
    const state = reduce(
      [event(runStarted()), event(delta("a".repeat(MAX_ASSISTANT_TEXT_LENGTH + 5)))],
      acceptedState(),
    );
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toHaveLength(
      MAX_ASSISTANT_TEXT_LENGTH,
    );
  });
});

describe("capping at a code point", () => {
  const EMOJI = "\u{1F600}";

  it("does not split a surrogate pair at the cap in a streamed text", () => {
    const filler = "a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 1);
    const state = reduce([event(runStarted()), event(delta(filler + EMOJI))], acceptedState());

    const text = messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text ?? "";
    expect(text).toBe(filler);
  });

  it("does not split a surrogate pair at the cap in flushed text", () => {
    const filler = "a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 2);
    const state = reduce(
      [event(runStarted()), event(delta("x")), { type: "deltaFlushed", text: filler + EMOJI }],
      acceptedState(),
    );

    const text = messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text ?? "";
    expect(text).toBe("x" + filler);
  });

  it("keeps an authoritative final text whole when it fits, emoji included", () => {
    const fits = "a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 2) + EMOJI;
    const state = reduce([event(runStarted()), event(assistantMessage(fits))], acceptedState());

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe(fits);
  });

  it("cuts an authoritative final text safely when it exceeds the cap", () => {
    const tooLong = "a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 1) + EMOJI;
    const state = reduce([event(runStarted()), event(assistantMessage(tooLong))], acceptedState());

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe(
      "a".repeat(MAX_ASSISTANT_TEXT_LENGTH - 1),
    );
  });
});

describe("reconciling the final text", () => {
  it.each([
    ["a shorter streamed text", "Hel"],
    ["a longer streamed text", "Hello there, and more that never made it"],
    ["no streamed text", ""],
  ])("the final message wins over %s", (_label, streamed) => {
    const streamEvents = streamed === "" ? [] : [event(delta(streamed))];
    const state = reduce(
      [
        event(runStarted()),
        ...streamEvents,
        event(assistantMessage("Hello")),
        event(runCompleted()),
      ],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toMatchObject({
      status: "complete",
      text: "Hello",
    });
    expect(state.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
  });

  it("completes the run and clears stopping and reconnecting", () => {
    const state = reduce(
      [
        event(runStarted()),
        { type: "stopRequested" },
        { type: "reconnecting", value: true },
        event(assistantMessage()),
        event(runCompleted()),
      ],
      acceptedState(),
    );

    expect(state.run).toMatchObject({
      status: "completed",
      isStopping: false,
      isReconnecting: false,
    });
  });
});

describe("terminal failures", () => {
  it("marks the assistant message failed and keeps its partial text", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(delta("Par")),
        event(runFailed({ error: { code: "timeout", message: "x", retryable: true } })),
      ],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toMatchObject({
      status: "failed",
      text: "Par",
    });
    expect(state.run.status).toBe("failed");
    expect(state.run.error).toEqual({
      code: "timeout",
      message: "The model service took too long to answer.",
      retryable: true,
    });
  });

  it("never shows the message text of the payload", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(
          runFailed({
            error: { code: "internal", message: "<script>alert(1)</script>", retryable: false },
          }),
        ),
      ],
      acceptedState(),
    );

    expect(JSON.stringify(state)).not.toContain("<script>");
    expect(state.run.error?.message).toBe("Something went wrong while answering.");
    expect(state.run.error?.retryable).toBe(false);
  });

  it("handles a failure with no assistant message", () => {
    const state = reduce(
      [event(runStarted()), event(runFailed({ messageId: null }))],
      acceptedState(),
    );

    expect(state.messages).toHaveLength(1);
    expect(state.run.status).toBe("failed");
  });

  it("handles a failure naming a message that is not in the list", () => {
    const state = reduce([event(runStarted()), event(runFailed())], acceptedState());
    expect(state.messages).toHaveLength(1);
    expect(state.run.status).toBe("failed");
  });
});

describe("cancel", () => {
  it("marks stopping, then cancelled with the partial text kept", () => {
    const stopping = reduce(
      [event(runStarted()), event(delta("Par")), { type: "stopRequested" }],
      acceptedState(),
    );
    expect(stopping.run).toMatchObject({ isStopping: true, status: "streaming" });

    const state = reduce([event(runCancelled())], stopping);
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toMatchObject({
      status: "cancelled",
      text: "Par",
    });
    expect(state.run).toMatchObject({ status: "cancelled", isStopping: false });
  });

  it("handles a cancel before any assistant message", () => {
    const state = reduce([event(runCancelled({ messageId: null }))], acceptedState());
    expect(state.run.status).toBe("cancelled");
    expect(state.messages).toHaveLength(1);
  });

  it("stopFailed ends stopping and shows the error while the run goes on", () => {
    const error: ChatError = { code: "unknown", message: "Could not stop.", retryable: false };
    const state = reduce(
      [{ type: "stopRequested" }, { type: "stopFailed", error }],
      acceptedState(),
    );

    expect(state.run).toMatchObject({ isStopping: false, status: "streaming", error });
  });
});

describe("event guards", () => {
  it("ignores an event with a seq already applied", () => {
    const first = delta("a", { seq: 1 });
    const state = reduce(
      [event(first), event(first), event(delta("b", { seq: 1 }))],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe("a");
    expect(state.run.lastSeq).toBe(1);
  });

  it("ignores an event with a lower seq", () => {
    const state = reduce(
      [event(delta("a", { seq: 5 })), event(delta("b", { seq: 3 }))],
      acceptedState(),
    );
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe("a");
  });

  it("ignores events of another run", () => {
    const state = reduce([event(delta("x", { runId: "run_OTHER" }))], acceptedState());

    expect(state.messages).toHaveLength(1);
    expect(state.run.lastSeq).toBe(0);
  });

  it("ignores events when no run is attached", () => {
    const state = reduce([event(delta("x"))]);
    expect(state.messages).toEqual([]);
  });

  it("tracks the last applied seq as a guard against applying an event twice", () => {
    const state = reduce(
      [event(runStarted()), event(delta("a")), event(delta("b"))],
      acceptedState(),
    );
    expect(state.run.lastSeq).toBe(3);
  });
});

describe("reattach", () => {
  const partial: ChatMessage = {
    key: TEST_ASSISTANT_MESSAGE_ID,
    id: TEST_ASSISTANT_MESSAGE_ID,
    role: "assistant",
    status: "streaming",
    text: "Hel",
  };

  it("does not double the text when the replay re-delivers it", () => {
    const loaded = reduce([{ type: "historyLoaded", messages: [partial], trimmed: false }]);
    const state = reduce(
      [
        { type: "runAccepted", runId: TEST_RUN_ID },
        event(runStarted()),
        event(delta("Hel")),
        event(delta("lo")),
      ],
      loaded,
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe("Hello");
    expect(state.messages).toHaveLength(1);
  });
});

describe("reattach to a run that ended before the replay", () => {
  const persisted = (status: ChatMessage["status"], text: string): ChatMessage => ({
    key: TEST_ASSISTANT_MESSAGE_ID,
    id: TEST_ASSISTANT_MESSAGE_ID,
    role: "assistant",
    status,
    text,
  });
  const userRow: ChatMessage = {
    key: TEST_USER_MESSAGE_ID,
    id: TEST_USER_MESSAGE_ID,
    role: "user",
    status: "complete",
    text: "Q",
  };

  it.each(["failed", "cancelled", "complete"] as const)(
    "does not double the text of a %s row when the replay re-delivers it",
    (status) => {
      const loaded = reduce([
        { type: "historyLoaded", messages: [userRow, persisted(status, "Par")], trimmed: false },
      ]);
      const state = reduce(
        [
          { type: "runAccepted", runId: TEST_RUN_ID },
          event(runStarted()),
          event(delta("Par")),
          event(delta("tial")),
        ],
        loaded,
      );

      expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toMatchObject({
        status: "streaming",
        text: "Partial",
      });
      expect(state.messages).toHaveLength(2);
    },
  );

  it("leaves assistant rows of earlier turns alone", () => {
    const earlier: ChatMessage = {
      key: "msg_OLD",
      id: "msg_OLD",
      role: "assistant",
      status: "complete",
      text: "Old answer",
    };
    const olderUser: ChatMessage = { ...userRow, key: "msg_U0", id: "msg_U0", text: "Q0" };
    const loaded = reduce([
      {
        type: "historyLoaded",
        messages: [olderUser, earlier, userRow, persisted("failed", "Par")],
        trimmed: false,
      },
    ]);

    const state = reduce([{ type: "runAccepted", runId: TEST_RUN_ID }], loaded);

    expect(messageByKey(state, "msg_OLD")?.text).toBe("Old answer");
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe("");
  });
});

describe("notices", () => {
  it("shows an error without changing the run status", () => {
    const error: ChatError = { code: "conversation_busy", message: "Busy", retryable: false };
    const state = reduce([{ type: "noticeShown", error }], initialChatState);

    expect(state.run).toMatchObject({ status: "idle", error });
  });
});

describe("connection state", () => {
  it("toggles reconnecting", () => {
    const on = reduce([{ type: "reconnecting", value: true }], acceptedState());
    expect(on.run.isReconnecting).toBe(true);
    expect(reduce([{ type: "reconnecting", value: false }], on).run.isReconnecting).toBe(false);
  });

  it("streamLost fails the run, settles live messages and drops unsent ones", () => {
    const error: ChatError = { code: "connection_lost", message: "Lost", retryable: true };
    const state = reduce(
      [
        event(runStarted()),
        event(delta("Par")),
        { type: "reconnecting", value: true },
        { type: "streamLost", error },
      ],
      acceptedState(),
    );

    expect(state.run).toMatchObject({ status: "failed", isReconnecting: false, error });
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.status).toBe("failed");
  });

  it("reset returns to the initial state", () => {
    expect(reduce([{ type: "reset" }], acceptedState())).toEqual(initialChatState);
  });
});

describe("tool events", () => {
  const SECOND = TEST_SECOND_ASSISTANT_MESSAGE_ID;

  /** Round 1 streams text and asks for a tool, the tool runs, round 2 streams the answer. */
  function toolRunEvents(): AntonEvent[] {
    return [
      runStarted(),
      delta("Let me "),
      delta("check."),
      assistantMessage("Let me check."),
      toolRequested(),
      toolStarted(),
      toolCompleted(),
      delta("Done", { messageId: SECOND }),
      delta(".", { messageId: SECOND }),
      assistantMessage("Done.", { messageId: SECOND }),
      runCompleted({ messageId: SECOND }),
    ];
  }

  it.each([
    ["tool.requested", () => toolRequested()],
    ["tool.started", () => toolStarted()],
    ["tool.completed", () => toolCompleted()],
  ] as const)("%s advances lastSeq and never changes the run status", (_type, build) => {
    const before = reduce([event(runStarted()), event(delta("Hi"))], acceptedState());
    const state = reduce([event(build())], before);

    expect(state.run).toEqual({ ...before.run, lastSeq: before.run.lastSeq + 1 });
  });

  it("dedupes a replayed tool event by seq", () => {
    const requested = toolRequested({ seq: 5 });
    const once = reduce([event(requested)], acceptedState());
    const twice = reduce([event(requested)], once);

    expect(twice).toBe(once);
    expect(twice.run.lastSeq).toBe(5);
  });

  it("ignores a tool event of another run", () => {
    const state = reduce([event(toolRequested({ runId: "run_OTHER" }))], acceptedState());

    expect(state.run.lastSeq).toBe(0);
  });

  it("does not end the run on a tool event, even a failed or cancelled outcome", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(toolRequested({ toolId: null })),
        event(toolStarted({ toolId: null })),
        event(toolCompleted({ toolId: null, outcome: { status: "failed", code: "tool_threw" } })),
        event(toolCompleted({ callOrdinal: 2, outcome: { status: "cancelled" } })),
      ],
      acceptedState(),
    );

    expect(state.run).toMatchObject({ status: "streaming", error: null });
  });

  it("builds a separate assistant message per round, in order", () => {
    const state = reduce(toolRunEvents().map(event), acceptedState());

    const assistants = state.messages.filter((message) => message.role === "assistant");
    expect(assistants).toMatchObject([
      {
        key: TEST_ASSISTANT_MESSAGE_ID,
        id: TEST_ASSISTANT_MESSAGE_ID,
        role: "assistant",
        status: "complete",
        text: "Let me check.",
        toolCalls: [{ key: "call_1", status: "done" }],
      },
      { key: SECOND, id: SECOND, role: "assistant", status: "complete", text: "Done." },
    ]);
    expect(state.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
    ]);
    expect(state.run.status).toBe("completed");
  });

  it("finalizes round 1 on its own assistant.message before round 2 starts", () => {
    const midRun = reduce(
      [...toolRunEvents().slice(0, 7).map(event), event(delta("Do", { messageId: SECOND }))],
      acceptedState(),
    );

    expect(messageByKey(midRun, TEST_ASSISTANT_MESSAGE_ID)?.status).toBe("complete");
    expect(messageByKey(midRun, SECOND)).toMatchObject({ status: "streaming", text: "Do" });
    expect(midRun.run.assistantKey).toBe(SECOND);
  });

  it("applies batched text to the message of the current round only", () => {
    const state = reduce(
      [
        ...toolRunEvents().slice(0, 7).map(event),
        event(delta("Do", { messageId: SECOND })),
        { type: "deltaFlushed", text: "ne" },
      ],
      acceptedState(),
    );

    expect(messageByKey(state, SECOND)?.text).toBe("Done");
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe("Let me check.");
  });

  it("lets the authoritative text win for each round separately", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(delta("partial one")),
        event(assistantMessage("One")),
        event(toolRequested()),
        event(delta("partial two", { messageId: SECOND })),
        event(assistantMessage("Two", { messageId: SECOND })),
        event(runCompleted({ messageId: SECOND })),
      ],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.text).toBe("One");
    expect(messageByKey(state, SECOND)?.text).toBe("Two");
  });

  it("keeps a round that only asked for a tool as an activity-only message", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(assistantMessage("")),
        event(toolRequested()),
        event(toolStarted()),
        event(toolCompleted()),
        event(delta("Answer", { messageId: SECOND })),
        event(assistantMessage("Answer", { messageId: SECOND })),
        event(runCompleted({ messageId: SECOND })),
      ],
      acceptedState(),
    );

    expect(state.messages.map((message) => message.key)).toEqual([
      LOCAL_KEY,
      TEST_ASSISTANT_MESSAGE_ID,
      SECOND,
    ]);
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toMatchObject({
      text: "",
      toolCalls: [{ status: "done" }],
    });
    expect(state.run.assistantKey).toBe(SECOND);
  });

  it("drops a streamed bubble when its authoritative text is empty", () => {
    const state = reduce(
      [event(runStarted()), event(delta("x")), event(assistantMessage(""))],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toBeUndefined();
    expect(state.run.assistantKey).toBeNull();
  });

  it("keeps the finished round and the partial text of the open one when the run fails", () => {
    const state = reduce(
      [
        ...toolRunEvents().slice(0, 7).map(event),
        event(delta("Par", { messageId: SECOND })),
        event(runFailed({ messageId: SECOND })),
      ],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toMatchObject({
      status: "complete",
      text: "Let me check.",
    });
    expect(messageByKey(state, SECOND)).toMatchObject({ status: "failed", text: "Par" });
    expect(state.run.status).toBe("failed");
  });

  it("keeps the finished round and the partial text of the open one when the run is cancelled", () => {
    const state = reduce(
      [
        ...toolRunEvents().slice(0, 7).map(event),
        event(delta("Par", { messageId: SECOND })),
        event(runCancelled({ messageId: SECOND })),
      ],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.status).toBe("complete");
    expect(messageByKey(state, SECOND)).toMatchObject({ status: "cancelled", text: "Par" });
    expect(state.run.status).toBe("cancelled");
  });

  it("fails the run when a tool round ends it with no open message", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(assistantMessage("")),
        event(toolRequested()),
        event(runFailed({ messageId: null })),
      ],
      acceptedState(),
    );

    expect(state.run.status).toBe("failed");
    expect(state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.toolCalls).toHaveLength(1);
  });

  it("keeps a finished round complete when a terminal event names no message", () => {
    for (const terminal of [runCancelled({ messageId: null }), runFailed({ messageId: null })]) {
      const state = reduce(
        [
          event(runStarted()),
          event(delta("Let me check.")),
          event(assistantMessage("Let me check.")),
          event(toolRequested()),
          event(terminal),
        ],
        acceptedState(),
      );

      expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)).toMatchObject({
        status: "complete",
        text: "Let me check.",
      });
    }
  });

  it("leaves a streaming round-1 bubble streaming when the stream is lost mid-tool", () => {
    const error: ChatError = { code: "connection_lost", message: "Lost", retryable: true };
    const state = reduce(
      [
        event(runStarted()),
        event(delta("Let me")),
        event(toolRequested()),
        { type: "streamLost", error },
      ],
      acceptedState(),
    );

    expect(messageByKey(state, TEST_ASSISTANT_MESSAGE_ID)?.status).toBe("failed");
  });
});

describe("reattach over a run with several rounds", () => {
  const SECOND = TEST_SECOND_ASSISTANT_MESSAGE_ID;
  const userRow: ChatMessage = {
    key: TEST_USER_MESSAGE_ID,
    id: TEST_USER_MESSAGE_ID,
    role: "user",
    status: "complete",
    text: "Q",
  };
  const row = (id: string, status: ChatMessage["status"], text: string): ChatMessage => ({
    key: id,
    id,
    role: "assistant",
    status,
    text,
  });

  function replayOfTwoRounds(): ChatAction[] {
    return [
      { type: "runAccepted", runId: TEST_RUN_ID },
      event(runStarted()),
      event(delta("Let me check.")),
      event(assistantMessage("Let me check.")),
      event(toolRequested()),
      event(toolStarted()),
      event(toolCompleted()),
      event(delta("Done", { messageId: SECOND })),
      event(delta(".", { messageId: SECOND })),
    ];
  }

  it("does not duplicate the text of earlier rounds when the replay starts at seq 0", () => {
    const loaded = reduce([
      {
        type: "historyLoaded",
        messages: [
          userRow,
          row(TEST_ASSISTANT_MESSAGE_ID, "complete", "Let me check."),
          row(SECOND, "streaming", "Do"),
        ],
        trimmed: false,
      },
    ]);

    const state = reduce(replayOfTwoRounds(), loaded);

    expect(state.messages.map((message) => [message.key, message.status, message.text])).toEqual([
      [TEST_USER_MESSAGE_ID, "complete", "Q"],
      [TEST_ASSISTANT_MESSAGE_ID, "complete", "Let me check."],
      [SECOND, "streaming", "Done."],
    ]);
  });

  it("rebuilds rounds that the loaded history did not have yet, in order", () => {
    const loaded = reduce([{ type: "historyLoaded", messages: [userRow], trimmed: false }]);

    const state = reduce(replayOfTwoRounds(), loaded);

    expect(state.messages.map((message) => message.key)).toEqual([
      TEST_USER_MESSAGE_ID,
      TEST_ASSISTANT_MESSAGE_ID,
      SECOND,
    ]);
  });

  it("finishes cleanly after the replay catches up with the live run", () => {
    const loaded = reduce([
      {
        type: "historyLoaded",
        messages: [
          userRow,
          row(TEST_ASSISTANT_MESSAGE_ID, "complete", "Let me check."),
          row(SECOND, "complete", "Done."),
        ],
        trimmed: false,
      },
    ]);

    const state = reduce(
      [
        ...replayOfTwoRounds(),
        event(assistantMessage("Done.", { messageId: SECOND })),
        event(runCompleted({ messageId: SECOND })),
      ],
      loaded,
    );

    expect(state.messages.map((message) => message.text)).toEqual(["Q", "Let me check.", "Done."]);
    expect(state.run.status).toBe("completed");
  });
});

describe("tool activity state", () => {
  function callsOf(state: ChatState) {
    return state.messages.flatMap((message) => message.toolCalls ?? []);
  }

  it("follows one call from running to done and pairs the events by callOrdinal", () => {
    const requested = reduce(
      [event(runStarted()), event(toolRequested({ toolId: "system.get_time" }))],
      acceptedState(),
    );
    expect(callsOf(requested)).toEqual([
      expect.objectContaining({ toolName: "system.get_time", status: "running", durationMs: null }),
    ]);

    const done = reduce(
      [
        event(toolStarted({ toolId: "system.get_time" })),
        event(toolCompleted({ toolId: "system.get_time", durationMs: 12 })),
      ],
      requested,
    );
    expect(callsOf(done)).toEqual([
      expect.objectContaining({ toolName: "system.get_time", status: "done", durationMs: 12 }),
    ]);
  });

  it("keeps two calls of one run apart by their ordinal", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(toolRequested({ callOrdinal: 1 })),
        event(toolRequested({ callOrdinal: 2 })),
        event(toolCompleted({ callOrdinal: 2, outcome: { status: "failed", code: "tool_threw" } })),
        event(toolCompleted({ callOrdinal: 1 })),
      ],
      acceptedState(),
    );

    expect(callsOf(state).map((call) => [call.key, call.status])).toEqual([
      ["call_1", "done"],
      ["call_2", "failed"],
    ]);
  });

  it.each([
    [{ status: "rejected", reason: "policy_denied" }, "rejected"],
    [{ status: "failed", code: "tool_threw" }, "failed"],
    [{ status: "timed_out" }, "failed"],
    [{ status: "cancelled" }, "failed"],
  ] as const)("shows the outcome %j as %s", (outcome, expected) => {
    const state = reduce(
      [event(runStarted()), event(toolRequested()), event(toolCompleted({ outcome }))],
      acceptedState(),
    );

    expect(callsOf(state)[0]?.status).toBe(expected);
  });

  it("shows an unknown tool without a name", () => {
    const state = reduce(
      [
        event(runStarted()),
        event(toolRequested({ toolId: null })),
        event(toolStarted({ toolId: null })),
      ],
      acceptedState(),
    );

    expect(callsOf(state)[0]?.toolName).toBeNull();
  });

  it("fills the previews from saved messages and changes nothing else", () => {
    const live = reduce(
      [
        event(runStarted()),
        event(toolRequested()),
        event(toolCompleted()),
        event(assistantMessage("Done.", { messageId: TEST_SECOND_ASSISTANT_MESSAGE_ID })),
      ],
      acceptedState(),
    );
    const saved = [
      {
        key: TEST_ASSISTANT_MESSAGE_ID,
        id: TEST_ASSISTANT_MESSAGE_ID,
        role: "assistant" as const,
        status: "complete" as const,
        text: "",
        toolCalls: [
          {
            key: "provider_call_a",
            toolName: "echo",
            status: "done" as const,
            durationMs: 3,
            argumentsPreview: '{"a":1}',
            resultPreview: "ok",
          },
        ],
      },
    ];

    const state = chatReducer(live, { type: "toolDetailsLoaded", messages: saved });

    expect(callsOf(state)[0]).toMatchObject({
      key: "call_1",
      status: "done",
      argumentsPreview: '{"a":1}',
      resultPreview: "ok",
    });
    expect(state.run).toBe(live.run);
  });
});

describe("tool activity across turns and endings", () => {
  const callsOf = (state: ChatState) => state.messages.flatMap((m) => m.toolCalls ?? []);

  it("keeps the ordinals of a second turn apart from the first turn's rows", () => {
    const firstTurn = reduce(
      [
        event(runStarted()),
        event(toolRequested({ callOrdinal: 1 })),
        event(toolCompleted({ callOrdinal: 1, durationMs: 11 })),
        event(assistantMessage("One", { messageId: TEST_SECOND_ASSISTANT_MESSAGE_ID })),
        event(runCompleted({ messageId: TEST_SECOND_ASSISTANT_MESSAGE_ID })),
      ],
      acceptedState(),
    );
    const secondRunId = "run_TEST2";
    const secondTurn = reduce(
      [
        { type: "sendStarted", localKey: "local_2", text: "Again" },
        { type: "runAccepted", runId: secondRunId },
        event(runStarted({ runId: secondRunId, seq: 1, userMessageId: "msg_USER2" })),
        event(toolRequested({ runId: secondRunId, seq: 2, callOrdinal: 1, messageId: "msg_A3" })),
        event(toolStarted({ runId: secondRunId, seq: 3, callOrdinal: 1 })),
        event(toolCompleted({ runId: secondRunId, seq: 4, callOrdinal: 1, durationMs: 99 })),
      ],
      firstTurn,
    );

    expect(callsOf(secondTurn).map((call) => call.durationMs)).toEqual([11, 99]);
  });

  it.each([
    ["run.completed", () => runCompleted()],
    ["run.failed", () => runFailed({ messageId: null })],
    ["run.cancelled", () => runCancelled({ messageId: null })],
  ] as const)("settles a row still running as failed on %s", (_name, terminal) => {
    const state = reduce(
      [event(runStarted()), event(toolRequested()), event(toolStarted()), event(terminal())],
      acceptedState(),
    );

    expect(callsOf(state)[0]?.status).toBe("failed");
  });

  it("does not merge previews when the live and saved call counts differ", () => {
    const live = reduce(
      [event(runStarted()), event(toolRequested()), event(toolCompleted())],
      acceptedState(),
    );
    const item = {
      key: "pc",
      toolName: "echo",
      status: "done" as const,
      durationMs: 1,
      argumentsPreview: "{}",
      resultPreview: "r",
    };
    const saved = [
      {
        key: TEST_ASSISTANT_MESSAGE_ID,
        id: TEST_ASSISTANT_MESSAGE_ID,
        role: "assistant" as const,
        status: "complete" as const,
        text: "",
        toolCalls: [item, item],
      },
    ];

    const state = chatReducer(live, { type: "toolDetailsLoaded", messages: saved });

    expect(callsOf(state)[0]?.argumentsPreview).toBeNull();
  });
});

describe("a run paused for approval (P5-03)", () => {
  /** Events are built in order inside one call, so their seq always rises. */
  function script(...tail: readonly (() => AntonEvent)[]): ChatState {
    const events = [
      runStarted(),
      assistantMessage("Saving it."),
      toolRequested(),
      toolStarted(),
      approvalRequired(),
      ...tail.map((build) => build()),
    ];
    return reduce(events.map(event), acceptedState());
  }

  const callStatuses = (state: ChatState): string[] =>
    state.messages.flatMap((message) => message.toolCalls ?? []).map((call) => call.status);

  it("shows the run as waiting and stops the spinner of the paused call", () => {
    const state = script();

    expect(state.run.status).toBe("awaiting_approval");
    expect(callStatuses(state)).toEqual(["waiting"]);
  });

  it("goes back to streaming and running when the decision arrives", () => {
    const state = script(() => approvalDecided());

    expect(state.run.status).toBe("streaming");
    expect(callStatuses(state)).toEqual(["running"]);
  });

  it("a terminal event after the pause settles the waiting call as failed", () => {
    const state = script(
      () => approvalDecided({ status: "revoked" }),
      () => runCancelled(),
    );

    expect(state.run.status).toBe("cancelled");
    expect(callStatuses(state)).toEqual(["failed"]);
  });

  it("a paused run found after a restart has no events but still shows as waiting", () => {
    const state = reduce([{ type: "pausedRunFound" }], acceptedState());

    expect(state.run.status).toBe("awaiting_approval");
    expect(state.run.error).toBeNull();
  });

  it("does nothing for a paused-run notice when no run is attached", () => {
    expect(reduce([{ type: "pausedRunFound" }]).run.status).toBe("idle");
  });
});
