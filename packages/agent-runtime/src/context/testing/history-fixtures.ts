import {
  assistantMessage,
  toolResultMessage,
  userMessage,
  type Message,
  type MessageStatus,
  type StoredMessage,
  type ToolCall,
} from "@anton/domain";
import type { ToolDefinition } from "@anton/model-providers";
import type { TokenEstimator } from "../types.js";

// Shared by the context builder tests: stored-row factories, a one-token-per-character estimator
// that makes every budget an exact sum, and a deep freeze for the purity tests.

/** One token per character: with the fixed per-message overhead every cost is an exact sum. */
export const perCharacter: TokenEstimator = (text) => text.length;

export interface RowFactory {
  user(text: string, status?: MessageStatus): StoredMessage;
  answer(text: string, status?: MessageStatus): StoredMessage;
  toolCalls(calls: readonly ToolCall[], status?: MessageStatus, text?: string): StoredMessage;
  result(
    callId: string,
    content?: string,
    status?: MessageStatus,
    isError?: boolean,
  ): StoredMessage;
  raw(message: Message, status?: MessageStatus): StoredMessage;
}

/** Rows with gap-free sequences, like the repository assigns them. */
export function createRowFactory(): RowFactory {
  let sequence = 0;
  const raw = (message: Message, status: MessageStatus = "complete"): StoredMessage => {
    sequence += 1;
    return {
      id: "msg_" + String(sequence),
      conversationId: "conv_1",
      sequence,
      message,
      status,
      providerMetadata: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
  };
  return {
    raw,
    user: (text, status) => raw(userMessage(text), status),
    answer: (text, status) => raw(assistantMessage(text), status),
    toolCalls: (calls, status, text = "") => raw(assistantMessage(text, calls), status),
    result: (callId, content = "result " + callId, status, isError = false) =>
      raw(toolResultMessage(callId, content, isError), status),
  };
}

export function call(id: string, name = "test.echo"): ToolCall {
  return { id, name, arguments: { q: id } };
}

export function toolDefinition(name = "test.echo"): ToolDefinition {
  return {
    name,
    description: "Test tool " + name,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
}

/** Element at `index`, or a loud test-setup error instead of a silent undefined. */
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error("test setup: no element at " + String(index));
  }
  return item;
}

/** Plain text of one message, for readable expectations. */
export function textOf(message: Message): string {
  switch (message.role) {
    case "system":
    case "tool":
      return message.content;
    case "user":
      return message.content.map((part) => (part.type === "text" ? part.text : "<image>")).join("");
    case "assistant":
      return (
        message.content.map((part) => part.text).join("") +
        message.toolCalls.map((toolCall) => "[call " + toolCall.id + "]").join("")
      );
  }
}

export function textsOf(messages: readonly Message[]): string[] {
  return messages.map(textOf);
}

/** Freezes the whole structure, so any write by the code under test throws in strict mode. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

/** Small seeded PRNG (mulberry32): reproducible, no dependency. */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}
