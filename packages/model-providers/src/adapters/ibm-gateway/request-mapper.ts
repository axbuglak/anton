import type { AssistantMessage, Message, UserMessage } from "@anton/domain";
import { InvalidRequestError } from "../../contracts/index.js";
import type { ModelRequest } from "../../contracts/index.js";
import type { ChatCompletionRequest, WireMessage } from "./wire-schema.js";

// Text parts of one message are joined with a newline: the gateway's text path is only verified
// with string content, and a canonical message normally holds a single part anyway.
const TEXT_PART_SEPARATOR = "\n";

export interface RequestMappingOptions {
  /** True to ask for a streamed answer. */
  readonly stream?: boolean;
}

/**
 * Maps a canonical request to the OpenAI-style body the gateway accepts.
 *
 * Text only (P1-04). `stream_options` is deliberately not sent: no live probe has shown that the
 * gateway accepts `include_usage`, and the stream mapper works without a usage chunk. The provider refuses tools, structured output and images earlier with an
 * `UnsupportedCapabilityError`. The checks here are a safety net so nothing is ever dropped
 * silently if that guard is bypassed.
 */
export function toChatCompletionRequest(
  request: ModelRequest,
  model: string,
  options: RequestMappingOptions = {},
): ChatCompletionRequest {
  assertTextOnly(request);

  const messages = request.messages.map(toWireMessage);
  const maxTokens = request.limits?.maxOutputTokens;
  return {
    model,
    messages,
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(options.stream === true ? { stream: true as const } : {}),
  };
}

function assertTextOnly(request: ModelRequest): void {
  if (request.tools !== undefined && request.tools.length > 0) {
    throw unsupported("tools");
  }
  if (request.responseSchema !== undefined) {
    throw unsupported("responseSchema");
  }
}

function toWireMessage(message: Message): WireMessage {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: joinUserText(message) };
    case "assistant":
      return { role: "assistant", content: joinAssistantText(message) };
    case "tool":
      throw unsupported("tool result messages");
  }
}

function joinUserText(message: UserMessage): string {
  const texts: string[] = [];
  for (const part of message.content) {
    if (part.type !== "text") {
      throw unsupported("image parts");
    }
    texts.push(part.text);
  }
  return texts.join(TEXT_PART_SEPARATOR);
}

function joinAssistantText(message: AssistantMessage): string {
  if (message.toolCalls.length > 0) {
    throw unsupported("assistant tool calls");
  }
  return message.content.map((part) => part.text).join(TEXT_PART_SEPARATOR);
}

function unsupported(feature: string): InvalidRequestError {
  return new InvalidRequestError(`The gateway text adapter cannot send ${feature} yet`);
}
