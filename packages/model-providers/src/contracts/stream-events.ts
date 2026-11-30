import type { ToolCall, Usage } from "@anton/domain";
import type { ProviderError } from "./errors.js";
import type { FinishReason } from "./request.js";

export interface TextDeltaEvent {
  readonly type: "text-delta";
  readonly text: string;
}

/** A fragment of a tool call whose arguments are still arriving as partial JSON text. */
export interface ToolCallDeltaEvent {
  readonly type: "tool-call-delta";
  readonly toolCallId: string;
  /** Present on the first fragment of a call. */
  readonly name?: string;
  readonly argumentsDelta: string;
}

export interface ToolCallCompleteEvent {
  readonly type: "tool-call-complete";
  readonly toolCall: ToolCall;
}

export interface UsageEvent {
  readonly type: "usage";
  readonly usage: Usage;
}

export interface DoneEvent {
  readonly type: "done";
  readonly finishReason: FinishReason;
}

/** Terminal. A stream that fails ends with this event, never with a silent stop. */
export interface StreamErrorEvent {
  readonly type: "error";
  readonly error: ProviderError;
}

export type ModelStreamEvent =
  | TextDeltaEvent
  | ToolCallDeltaEvent
  | ToolCallCompleteEvent
  | UsageEvent
  | DoneEvent
  | StreamErrorEvent;
