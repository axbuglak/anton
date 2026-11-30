import type { JsonObject } from "./json.js";

export interface TextPart {
  readonly type: "text";
  readonly text: string;
}

/** A reference to stored image data. The bytes never travel inside a message. */
export interface ImageReferencePart {
  readonly type: "image";
  readonly reference: string;
  readonly mediaType: string;
}

export type ContentPart = TextPart | ImageReferencePart;

export interface ToolCall {
  /** Identifies the call so the matching tool result can refer back to it. */
  readonly id: string;
  /** Internal tool ID such as `obsidian.search`, never a provider-specific alias. */
  readonly name: string;
  readonly arguments: JsonObject;
}

export interface SystemMessage {
  readonly role: "system";
  readonly content: string;
}

export interface UserMessage {
  readonly role: "user";
  readonly content: readonly ContentPart[];
}

export interface AssistantMessage {
  readonly role: "assistant";
  readonly content: readonly TextPart[];
  readonly toolCalls: readonly ToolCall[];
}

export interface ToolResultMessage {
  readonly role: "tool";
  readonly toolCallId: string;
  readonly content: string;
  readonly isError: boolean;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

export function systemMessage(text: string): SystemMessage {
  return { role: "system", content: text };
}

export function userMessage(text: string): UserMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

export function assistantMessage(
  text: string,
  toolCalls: readonly ToolCall[] = [],
): AssistantMessage {
  const content: readonly TextPart[] = text === "" ? [] : [{ type: "text", text }];
  return { role: "assistant", content, toolCalls };
}

export function toolResultMessage(
  toolCallId: string,
  content: string,
  isError = false,
): ToolResultMessage {
  return { role: "tool", toolCallId, content, isError };
}
