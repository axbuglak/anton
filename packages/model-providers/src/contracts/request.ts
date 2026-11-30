import type { AssistantMessage, JsonObject, Message, Usage } from "@anton/domain";

/** A tool the model may call. `name` is the internal tool ID. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the arguments object. */
  readonly inputSchema: JsonObject;
}

export interface ModelLimits {
  readonly maxOutputTokens?: number;
}

export interface ModelRequest {
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolDefinition[];
  /** JSON Schema the final answer must follow. Needs the structuredOutput capability. */
  readonly responseSchema?: JsonObject;
  readonly limits?: ModelLimits;
}

export type FinishReason = "stop" | "tool_calls" | "length";

export interface ModelResponse {
  readonly message: AssistantMessage;
  readonly finishReason: FinishReason;
  readonly usage: Usage;
}

export interface GenerateOptions {
  /** Primary cancellation mechanism: aborting stops the request and ends the stream. */
  readonly signal?: AbortSignal;
  /** Lets `ModelProvider.cancel` find this request. Optional, since the signal is enough. */
  readonly requestId?: string;
}
