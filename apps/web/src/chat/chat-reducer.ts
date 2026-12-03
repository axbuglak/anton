import { MAX_ASSISTANT_TEXT_LENGTH } from "@anton/shared";
import type { AntonEvent } from "@anton/shared";
import type { ChatAction, ChatMessage, ChatState, RunState } from "./chat-types.js";
import { describeRunError } from "./error-messages.js";

const IDLE_RUN: RunState = {
  status: "idle",
  runId: null,
  lastSeq: 0,
  assistantKey: null,
  isStopping: false,
  isReconnecting: false,
  error: null,
  lastSentText: null,
};

export const initialChatState: ChatState = {
  messages: [],
  historyTrimmed: false,
  run: IDLE_RUN,
};

const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;

/** Cuts at the shared maximum, one unit earlier when the cut would split a surrogate pair. */
function capText(text: string): string {
  if (text.length <= MAX_ASSISTANT_TEXT_LENGTH) return text;
  const lastKept = text.charCodeAt(MAX_ASSISTANT_TEXT_LENGTH - 1);
  const splitsPair = lastKept >= HIGH_SURROGATE_START && lastKept <= HIGH_SURROGATE_END;
  return text.slice(0, splitsPair ? MAX_ASSISTANT_TEXT_LENGTH - 1 : MAX_ASSISTANT_TEXT_LENGTH);
}

function isUnacknowledgedUserMessage(message: ChatMessage): boolean {
  return message.role === "user" && message.id === null;
}

function mapMessage(
  messages: readonly ChatMessage[],
  key: string,
  update: (message: ChatMessage) => ChatMessage,
): readonly ChatMessage[] {
  return messages.map((message) => (message.key === key ? update(message) : message));
}

function withRun(state: ChatState, run: Partial<RunState>): ChatState {
  return { ...state, run: { ...state.run, ...run } };
}

/** Sets the status of the assistant message `messageId` when it is in the list. */
function settleMessage(
  messages: readonly ChatMessage[],
  messageId: string | null,
  status: ChatMessage["status"],
): readonly ChatMessage[] {
  if (messageId === null) return messages;
  return mapMessage(messages, messageId, (message) => ({ ...message, status }));
}

function applyDelta(state: ChatState, messageId: string, text: string): ChatState {
  const existing = state.messages.find((message) => message.key === messageId);
  const assistant: ChatMessage = {
    key: messageId,
    id: messageId,
    role: "assistant",
    status: "streaming",
    text: capText((existing?.text ?? "") + text),
  };
  const messages =
    existing === undefined
      ? [...state.messages, assistant]
      : mapMessage(state.messages, messageId, () => assistant);
  return { ...state, messages, run: { ...state.run, assistantKey: messageId } };
}

function withoutMessage(state: ChatState, messageId: string): ChatState {
  const { assistantKey } = state.run;
  return {
    ...state,
    messages: state.messages.filter((message) => message.key !== messageId),
    run: assistantKey === messageId ? { ...state.run, assistantKey: null } : state.run,
  };
}

/**
 * The final text is authoritative: it replaces whatever was streamed, shorter or longer. A round
 * that only asked for tools settles with an empty text: there is nothing to show, so it leaves no
 * bubble (the same rows are dropped from a loaded history).
 */
function applyAssistantMessage(state: ChatState, messageId: string, text: string): ChatState {
  if (text === "") return withoutMessage(state, messageId);
  const assistant: ChatMessage = {
    key: messageId,
    id: messageId,
    role: "assistant",
    status: "complete",
    text: capText(text),
  };
  const exists = state.messages.some((message) => message.key === messageId);
  const messages = exists
    ? mapMessage(state.messages, messageId, () => assistant)
    : [...state.messages, assistant];
  return { ...state, messages, run: { ...state.run, assistantKey: messageId } };
}

/** `run.started` tells the optimistic user message its server id. Its key stays, so React keeps the node. */
function acknowledgeUserMessage(state: ChatState, userMessageId: string): ChatState {
  const messages = state.messages.map((message) =>
    isUnacknowledgedUserMessage(message)
      ? { ...message, id: userMessageId, status: "complete" as const }
      : message,
  );
  return { ...state, messages };
}

const SETTLED_RUN: Partial<RunState> = { isStopping: false, isReconnecting: false };

function applyEvent(state: ChatState, event: AntonEvent): ChatState {
  switch (event.type) {
    case "run.started":
      return acknowledgeUserMessage(state, event.payload.userMessageId);
    case "assistant.delta":
      return applyDelta(state, event.payload.messageId, event.payload.text);
    case "assistant.message":
      return applyAssistantMessage(state, event.payload.messageId, event.payload.text);
    case "run.completed":
      return {
        ...state,
        messages: settleMessage(state.messages, event.payload.messageId, "complete"),
        run: { ...state.run, ...SETTLED_RUN, status: "completed", error: null },
      };
    case "run.failed":
      return {
        ...state,
        messages: settleMessage(state.messages, event.payload.messageId, "failed"),
        run: {
          ...state.run,
          ...SETTLED_RUN,
          status: "failed",
          error: describeRunError(event.payload.error),
        },
      };
    case "run.cancelled":
      return {
        ...state,
        messages: settleMessage(state.messages, event.payload.messageId, "cancelled"),
        run: { ...state.run, ...SETTLED_RUN, status: "cancelled", error: null },
      };
    // Not rendered yet: the tool UI arrives with P3-08. The event still advances `lastSeq`.
    case "tool.requested":
    case "tool.started":
    case "tool.completed":
      return state;
  }
}

function applyStreamEvent(state: ChatState, event: AntonEvent): ChatState {
  const { run } = state;
  // A stray event of another run, or one already applied (a replay), must change nothing.
  if (event.runId !== run.runId || event.seq <= run.lastSeq) return state;
  return withRun(applyEvent(state, event), { lastSeq: event.seq });
}

function appendFlushedText(state: ChatState, text: string): ChatState {
  const { assistantKey } = state.run;
  if (assistantKey === null) return state;
  const messages = mapMessage(state.messages, assistantKey, (message) => ({
    ...message,
    text: capText(message.text + text),
  }));
  return { ...state, messages };
}

/** Local state that needs no server round trip: the message the user just sent. */
function startSend(state: ChatState, localKey: string, text: string): ChatState {
  const optimistic: ChatMessage = {
    key: localKey,
    id: null,
    role: "user",
    status: "sending",
    text,
  };
  return {
    ...state,
    messages: [...state.messages, optimistic],
    run: { ...IDLE_RUN, status: "sending", lastSentText: text },
  };
}

/** The server never took the message: it leaves the list and the error is shown while idle. */
function rejectSend(state: ChatState, error: NonNullable<RunState["error"]>): ChatState {
  return {
    ...state,
    messages: state.messages.filter((message) => !isUnacknowledgedUserMessage(message)),
    run: { ...state.run, ...SETTLED_RUN, status: "idle", error },
  };
}

/**
 * Streaming starts as soon as the server accepted the message, not at `run.started`: the UI
 * shows the busy state without waiting for the first event. The accepted message is no longer
 * "sending", though it keeps no server id until `run.started` names it.
 */
function acceptRun(state: ChatState, runId: string): ChatState {
  // A stream attaches from its first event, so the answer of this turn is re-delivered in full,
  // whatever state it was saved in (the run may have ended between two reads). Keeping its text
  // would show it twice. Only rows after the last user message belong to this turn.
  const lastUserIndex = state.messages.findLastIndex((message) => message.role === "user");
  const messages = state.messages.map((message, index) => {
    if (message.status === "sending") return { ...message, status: "complete" as const };
    if (message.role === "assistant" && index > lastUserIndex) {
      return { ...message, status: "streaming" as const, text: "" };
    }
    return message;
  });
  return {
    ...state,
    messages,
    run: { ...state.run, status: "streaming", runId, lastSeq: 0, assistantKey: null, error: null },
  };
}

/** Persisted state replaces everything the run knew: the list, the resume point and any error. */
function replaceHistory(
  state: ChatState,
  messages: readonly ChatMessage[],
  trimmed: boolean,
): ChatState {
  return {
    messages,
    historyTrimmed: trimmed,
    run: { ...IDLE_RUN, lastSentText: state.run.lastSentText },
  };
}

/**
 * No stream feeds an assistant message any more, so none may keep looking live. A message the
 * server never acknowledged is dropped: it was not sent.
 */
function loseStream(state: ChatState, error: NonNullable<RunState["error"]>): ChatState {
  const messages = state.messages
    .filter((message) => message.status !== "sending")
    .map((message) =>
      message.status === "streaming" ? { ...message, status: "failed" as const } : message,
    );
  return {
    ...state,
    messages,
    run: { ...state.run, ...SETTLED_RUN, status: "failed", error },
  };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "historyLoaded":
      return replaceHistory(state, action.messages, action.trimmed);
    case "sendStarted":
      return startSend(state, action.localKey, action.text);
    case "sendRejected":
      return rejectSend(state, action.error);
    case "runAccepted":
      return acceptRun(state, action.runId);
    case "streamEvent":
      return applyStreamEvent(state, action.event);
    case "deltaFlushed":
      return appendFlushedText(state, action.text);
    case "stopRequested":
      return withRun(state, { isStopping: true });
    case "stopFailed":
      return withRun(state, { isStopping: false, error: action.error });
    case "reconnecting":
      return withRun(state, { isReconnecting: action.value });
    case "noticeShown":
      return withRun(state, { error: action.error });
    case "streamLost":
      return loseStream(state, action.error);
    case "reset":
      return initialChatState;
  }
}
