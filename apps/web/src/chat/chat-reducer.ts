import { MAX_ASSISTANT_TEXT_LENGTH } from "@anton/shared";
import type { AntonEvent } from "@anton/shared";
import type {
  ChatAction,
  ChatMessage,
  ChatState,
  RunState,
  ToolActivityItem,
} from "./chat-types.js";
import { describeRunError } from "./error-messages.js";
import { toolStatusOf } from "./tool-status.js";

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
    ...(existing?.toolCalls === undefined ? {} : { toolCalls: existing.toolCalls }),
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
  const existing = state.messages.find((message) => message.key === messageId);
  if (text === "" && existing?.toolCalls === undefined) return withoutMessage(state, messageId);
  const assistant: ChatMessage = {
    key: messageId,
    id: messageId,
    role: "assistant",
    status: "complete",
    text: capText(text),
    ...(existing?.toolCalls === undefined ? {} : { toolCalls: existing.toolCalls }),
  };
  const exists = existing !== undefined;
  const messages = exists
    ? mapMessage(state.messages, messageId, () => assistant)
    : [...state.messages, assistant];
  return { ...state, messages, run: { ...state.run, assistantKey: messageId } };
}

/**
 * `callOrdinal` is unique per run, not per conversation: a second turn starts at 1 again. Only
 * the messages after the last user message belong to the current run, so lookups stay there.
 */
function currentRunStart(messages: readonly ChatMessage[]): number {
  return messages.findLastIndex((message) => message.role === "user") + 1;
}

/** No event can follow a terminal one, so a row still running will never finish: it failed. */
function settleRunningCalls(messages: readonly ChatMessage[]): readonly ChatMessage[] {
  return messages.map((message) =>
    message.toolCalls?.some((call) => call.status === "running" || call.status === "waiting") ===
    true
      ? {
          ...message,
          toolCalls: message.toolCalls.map((call) =>
            call.status === "running" || call.status === "waiting"
              ? { ...call, status: "failed" as const }
              : call,
          ),
        }
      : message,
  );
}

/** The paused call is not running: its spinner stops until the decision. */
function markCallsWaiting(
  messages: readonly ChatMessage[],
  callOrdinal: number,
): readonly ChatMessage[] {
  const key = `call_${String(callOrdinal)}`;
  return messages.map((message) =>
    message.toolCalls?.some((call) => call.key === key && call.status === "running") === true
      ? {
          ...message,
          toolCalls: message.toolCalls.map((call) =>
            call.key === key ? { ...call, status: "waiting" as const } : call,
          ),
        }
      : message,
  );
}

/** The tool round's message is already settled on the server, so it never shows as answering. */
function addToolCall(
  state: ChatState,
  messageId: string,
  callOrdinal: number,
  toolName: string | null,
): ChatState {
  const item: ToolActivityItem = {
    key: `call_${String(callOrdinal)}`,
    toolName,
    status: "running",
    durationMs: null,
    argumentsPreview: null,
    resultPreview: null,
  };
  const existing = state.messages.find((message) => message.key === messageId);
  if (existing === undefined) {
    const created: ChatMessage = {
      key: messageId,
      id: messageId,
      role: "assistant",
      status: "complete",
      text: "",
      toolCalls: [item],
    };
    return { ...state, messages: [...state.messages, created] };
  }
  const calls = existing.toolCalls ?? [];
  if (calls.some((call) => call.key === item.key)) return state;
  return {
    ...state,
    messages: mapMessage(state.messages, messageId, (message) => ({
      ...message,
      toolCalls: [...calls, item],
    })),
  };
}

/** The ordinal is unique per run, so the call is found wherever its round's message sits. */
function updateToolCall(
  state: ChatState,
  callOrdinal: number,
  update: (call: ToolActivityItem) => ToolActivityItem,
): ChatState {
  const key = `call_${String(callOrdinal)}`;
  const owner = state.messages
    .slice(currentRunStart(state.messages))
    .find((message) => message.toolCalls?.some((call) => call.key === key));
  if (owner === undefined) return state;
  return {
    ...state,
    messages: mapMessage(state.messages, owner.key, (message) => ({
      ...message,
      toolCalls: (message.toolCalls ?? []).map((call) => (call.key === key ? update(call) : call)),
    })),
  };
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
        messages: settleRunningCalls(
          settleMessage(state.messages, event.payload.messageId, "complete"),
        ),
        run: { ...state.run, ...SETTLED_RUN, status: "completed", error: null },
      };
    case "run.failed":
      return {
        ...state,
        messages: settleRunningCalls(
          settleMessage(state.messages, event.payload.messageId, "failed"),
        ),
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
        messages: settleRunningCalls(
          settleMessage(state.messages, event.payload.messageId, "cancelled"),
        ),
        run: { ...state.run, ...SETTLED_RUN, status: "cancelled", error: null },
      };
    case "tool.requested":
      return addToolCall(
        state,
        event.payload.messageId,
        event.payload.callOrdinal,
        event.payload.toolId,
      );
    case "tool.started":
      return updateToolCall(state, event.payload.callOrdinal, (call) => ({
        ...call,
        toolName: call.toolName ?? event.payload.toolId,
      }));
    case "tool.completed":
      return updateToolCall(state, event.payload.callOrdinal, (call) => ({
        ...call,
        toolName: call.toolName ?? event.payload.toolId,
        status: toolStatusOf(event.payload.outcome.status),
        durationMs: event.payload.durationMs,
      }));
    // The approval card is P5-04. Until then the run just waits, and a reload shows the state.
    case "approval.required":
      // Nothing is running now: the call row stops its spinner and the run reads as waiting.
      return {
        ...state,
        messages: markCallsWaiting(state.messages, event.payload.callOrdinal),
        run: { ...state.run, status: "awaiting_approval" },
      };
    case "approval.decided":
      // Back to streaming: the run is about to continue (or end with its own terminal event).
      return state.run.status === "awaiting_approval"
        ? {
            ...state,
            messages: state.messages.map((message) =>
              message.toolCalls?.some((call) => call.status === "waiting") === true
                ? {
                    ...message,
                    toolCalls: message.toolCalls.map((call) =>
                      call.status === "waiting" ? { ...call, status: "running" as const } : call,
                    ),
                  }
                : message,
            ),
            run: { ...state.run, status: "streaming" },
          }
        : state;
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

/**
 * Previews exist only in saved messages. Matched by message id and position: a round's calls are
 * stored in the order their ordinals were assigned. Nothing else of a live message changes.
 */
function mergeToolDetails(state: ChatState, saved: readonly ChatMessage[]): ChatState {
  const byId = new Map(saved.map((message) => [message.key, message]));
  const messages = state.messages.map((message) => {
    const stored = byId.get(message.key)?.toolCalls;
    // Only an equal count is merged: the live rows have no provider call id, so matching by
    // position is safe only when both sides list the same number of calls for this message.
    if (message.toolCalls === undefined || stored?.length !== message.toolCalls.length) {
      return message;
    }
    return {
      ...message,
      toolCalls: message.toolCalls.map((call, index) => ({
        ...call,
        argumentsPreview: call.argumentsPreview ?? stored[index]?.argumentsPreview ?? null,
        resultPreview: call.resultPreview ?? stored[index]?.resultPreview ?? null,
      })),
    };
  });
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
  // Relies on a new stream always replaying from seq 0: `followRun` passes no `lastSeq`, so the
  // server sends no `Last-Event-ID` and delivers every event of the run again.
  // A turn that used tools is rebuilt whole from its replayed events (tool rows included), so its
  // saved assistant rows leave: keeping them would put a rebuilt tool round after a saved answer.
  const isTurnRow = (message: ChatMessage, index: number): boolean =>
    message.role === "assistant" && index > lastUserIndex;
  const turnUsedTools = state.messages.some(
    (message, index) => isTurnRow(message, index) && message.toolCalls !== undefined,
  );
  const messages = state.messages
    .map((message, index) => {
      if (message.status === "sending") return { ...message, status: "complete" as const };
      if (isTurnRow(message, index)) {
        return { ...message, status: "streaming" as const, text: "" };
      }
      return message;
    })
    .filter((message, index) => !(turnUsedTools && isTurnRow(message, index)));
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
  const messages = settleRunningCalls(
    state.messages
      .filter((message) => message.status !== "sending")
      .map((message) =>
        message.status === "streaming" ? { ...message, status: "failed" as const } : message,
      ),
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
    case "pausedRunFound":
      // The server holds a run that waits for approval but has no events to replay.
      return state.run.runId === null
        ? state
        : { ...state, run: { ...state.run, status: "awaiting_approval", isReconnecting: false } };
    case "streamEvent":
      return applyStreamEvent(state, action.event);
    case "deltaFlushed":
      return appendFlushedText(state, action.text);
    case "toolDetailsLoaded":
      return mergeToolDetails(state, action.messages);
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
