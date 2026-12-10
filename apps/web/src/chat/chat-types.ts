import type { AntonEvent, ApiErrorCode, MessageDto, RunErrorCode } from "@anton/shared";
import type { RUN_STATUSES as SHARED_RUN_STATUSES } from "@anton/shared";

type Assert<T extends true> = T;
import type { UsedSources } from "./use-run-sources.js";
import type { FrameScheduler } from "./frame-batcher.js";

export type RunStatus =
  | "idle"
  | "sending"
  | "streaming"
  /** The server paused the run for the user's decision (P5-03). Stop stays available. */
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

// Linked to the shared run-status list, so a rename there fails to compile here.
export type AwaitingApprovalIsASharedStatus = Assert<
  "awaiting_approval" extends (typeof SHARED_RUN_STATUSES)[number] ? true : false
>;

/** `sending` exists only for a local user message the server has not acknowledged yet. */
export type ChatMessageStatus = "sending" | MessageDto["status"];

export type ToolActivityStatus = "running" | "waiting" | "done" | "failed" | "rejected";

/**
 * One tool call inside an assistant turn. Live, `key` is derived from the call ordinal and the
 * previews are null until the run ends (the events carry facts only, ADR-0027). From history, `key`
 * is the provider call id. Previews are redacted untrusted text: show them as plain text only.
 */
export interface ToolActivityItem {
  readonly key: string;
  /** Null when the name is not known (the model named a tool that does not exist). */
  readonly toolName: string | null;
  readonly status: ToolActivityStatus;
  readonly durationMs: number | null;
  readonly argumentsPreview: string | null;
  readonly resultPreview: string | null;
}

export interface ChatMessage {
  /** Stable React key. A local message keeps its key when the server assigns an id. */
  readonly key: string;
  /** Server id, or null while the message is local only. */
  readonly id: string | null;
  readonly role: "user" | "assistant";
  readonly status: ChatMessageStatus;
  readonly text: string;
  /** Tool calls this assistant turn made, in order. Absent when there are none. */
  readonly toolCalls?: readonly ToolActivityItem[];
}

export type ChatErrorCode = ApiErrorCode | RunErrorCode | "network" | "connection_lost" | "unknown";

/**
 * Fixed, user-readable text. Never server text, never an error message from a library.
 *
 * Contract for the UI:
 * - `retryable` is true only when the message provably was not accepted (a rejected send) or a
 *   `run.failed` event said so. It is never true after a lost stream: the message may already be
 *   answered, so sending it again could duplicate it.
 * - `reloadable` is true when the live answer was lost or a reload failed: show "Reload"
 *   (`reloadHistory`) and no "Try again". `code === "connection_lost"` always implies it.
 */
export interface ChatError {
  readonly message: string;
  readonly retryable: boolean;
  readonly code: ChatErrorCode;
  readonly reloadable?: boolean;
}

/** `not_found`: the server does not know the conversation (a deep link to a removed one). */
export type HistoryState = "loading" | "ready" | "error" | "not_found";

export interface UseRunResult {
  readonly messages: readonly ChatMessage[];
  readonly status: RunStatus;
  /** What retrieval put into the answer of the run that just ended in this page, if anything. */
  readonly sources: UsedSources | null;
  readonly error: ChatError | null;
  readonly isStopping: boolean;
  readonly isReconnecting: boolean;
  readonly historyState: HistoryState;
  /**
   * True when some messages are not shown (render cap or page cap). After a page cap the newest
   * messages may be the missing ones, until the server offers a tail parameter (P2-08).
   */
  readonly historyTrimmed: boolean;
  readonly canRetry: boolean;
  /**
   * False while the history loads, a message is being sent or an answer is running. The UI
   * disables submission then: `send` would return `accepted: false` without telling why.
   */
  readonly canSend: boolean;
  /**
   * `accepted: false` means the text was not sent (or not provably sent) and the composer must
   * keep it. After a lost response, `accepted: true` means the reloaded history ends with this
   * very text, so a run from another tab never counts as this send.
   */
  send(text: string): Promise<{ readonly accepted: boolean }>;
  cancel(): void;
  retry(): void;
  reloadHistory(): void;
}

export interface UseRunOptions {
  /** Null means no conversation yet: the first `send` creates one. */
  readonly conversationId: string | null;
  /** Called once a conversation was created for the first message. */
  onConversationCreated(id: string): void;
  /** Injected so tests control frame timing. Default: `requestAnimationFrame`. */
  readonly scheduleFrame?: FrameScheduler;
}

export interface RunState {
  readonly status: RunStatus;
  /** Null until the server accepted the message. */
  readonly runId: string | null;
  /**
   * `seq` of the last applied event. Only a guard against applying an event twice: a reattach
   * always replays from seq 0 and resets it, and batched deltas do not advance it.
   */
  readonly lastSeq: number;
  /** Key of the assistant message being built, once `run.started` or the first delta arrived. */
  readonly assistantKey: string | null;
  readonly isStopping: boolean;
  readonly isReconnecting: boolean;
  readonly error: ChatError | null;
  /** The text of the last send, kept so a retry can resend it. Null when nothing was sent. */
  readonly lastSentText: string | null;
}

/**
 * Everything the reducer needs. Pending delta text is deliberately not here: it lives in the
 * frame batcher and reaches the state through `deltaFlushed`, so a delta costs one render per frame.
 */
export interface ChatState {
  readonly messages: readonly ChatMessage[];
  readonly historyTrimmed: boolean;
  readonly run: RunState;
}

export type ChatAction =
  | { readonly type: "pausedRunFound" }
  | {
      readonly type: "historyLoaded";
      readonly messages: readonly ChatMessage[];
      readonly trimmed: boolean;
    }
  | { readonly type: "sendStarted"; readonly localKey: string; readonly text: string }
  | { readonly type: "sendRejected"; readonly error: ChatError }
  | { readonly type: "runAccepted"; readonly runId: string }
  | { readonly type: "streamEvent"; readonly event: AntonEvent }
  | { readonly type: "deltaFlushed"; readonly text: string }
  /** Fills the previews of live tool rows from the saved messages once the run has ended. */
  | { readonly type: "toolDetailsLoaded"; readonly messages: readonly ChatMessage[] }
  | { readonly type: "stopRequested" }
  | { readonly type: "stopFailed"; readonly error: ChatError }
  | { readonly type: "reconnecting"; readonly value: boolean }
  | { readonly type: "streamLost"; readonly error: ChatError }
  /** An error to show while nothing runs: it changes neither the status nor the messages. */
  | { readonly type: "noticeShown"; readonly error: ChatError }
  | { readonly type: "reset" };
