import type {
  AssistantMessage,
  JsonObject,
  Message,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@anton/domain";
import { InvalidRequestError } from "../../contracts/index.js";
import type { ModelRequest, ToolDefinition } from "../../contracts/index.js";
import type { ToolNameTable } from "./tool-name-mapper.js";
import type {
  ChatCompletionRequest,
  WireAssistantMessage,
  WireMessage,
  WireResponseFormat,
  WireTool,
  WireToolCall,
  WireToolMessage,
} from "./wire-schema.js";

// Text parts of one message are joined with a newline: the gateway's text path is only verified
// with string content, and a canonical message normally holds a single part anyway.
const TEXT_PART_SEPARATOR = "\n";

/** The wire has no error flag on a tool message, so a failed tool is marked in the text itself. */
export const TOOL_ERROR_PREFIX = "Error: ";

/** Name the gateway shows for the structured-output schema; the canonical request has none. */
export const RESPONSE_FORMAT_NAME = "anton_response";

export interface RequestMappingOptions {
  /** True to ask for a streamed answer. */
  readonly stream?: boolean;
}

/**
 * Maps a canonical request to the OpenAI-style body the gateway accepts (ADR-0007).
 *
 * `table` is built once per request by the provider (`createToolNameTable`), so the names sent here
 * and the names decoded from the answer come from the same mapping.
 *
 * Never sent: `tool_choice`, `parallel_tool_calls` (the gateway's defaults are the verified
 * behaviour) and `stream_options` (no live probe has shown that the gateway accepts `include_usage`).
 * Images are refused earlier with an `UnsupportedCapabilityError`; the check here is a safety net so
 * nothing is ever dropped silently.
 */
export function toChatCompletionRequest(
  request: ModelRequest,
  model: string,
  table: ToolNameTable,
  options: RequestMappingOptions = {},
): ChatCompletionRequest {
  const maxTokens = request.limits?.maxOutputTokens;
  return {
    model,
    messages: toWireMessages(request.messages, table),
    ...(request.tools === undefined || request.tools.length === 0
      ? {}
      : { tools: request.tools.map((tool) => toWireTool(tool, table)) }),
    ...(request.responseSchema === undefined
      ? {}
      : { response_format: toResponseFormat(request.responseSchema) }),
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(options.stream === true ? { stream: true as const } : {}),
  };
}

function toWireTool(tool: ToolDefinition, table: ToolNameTable): WireTool {
  return {
    type: "function",
    function: {
      name: table.toWire(tool.name),
      description: tool.description,
      // Passed through as given: the schema is the tool author's, and mutating it would change
      // what the registry validates against.
      parameters: tool.inputSchema,
    },
  };
}

function toResponseFormat(schema: JsonObject): WireResponseFormat {
  return {
    type: "json_schema",
    // `strict: true` is verified only for a flat `additionalProperties: false` schema (ADR-0007).
    // How the gateway treats a nested schema under strict mode is an open live check.
    json_schema: { name: RESPONSE_FORMAT_NAME, strict: true, schema },
  };
}

function toWireMessages(messages: readonly Message[], table: ToolNameTable): WireMessage[] {
  // A result may only answer a call made earlier in the same history, and only once. Call ids are
  // unique per history, so an id seen twice means a corrupted or replayed conversation.
  // ASSUMPTION (unverified, live-check item): tool history without any declared tools is sent as
  // is, because how the gateway treats that is not known yet, so it is not refused here.
  const callIds: CallIds = { known: new Set(), answered: new Set() };
  return messages.map((message) => {
    switch (message.role) {
      case "system":
        return { role: "system", content: message.content };
      case "user":
        return { role: "user", content: joinUserText(message) };
      case "assistant":
        for (const call of message.toolCalls) {
          registerCallId(call.id, callIds.known);
        }
        return toWireAssistantMessage(message, table);
      case "tool":
        return toWireToolMessage(message, callIds);
    }
  });
}

interface CallIds {
  readonly known: Set<string>;
  readonly answered: Set<string>;
}

function registerCallId(id: string, known: Set<string>): void {
  if (known.has(id)) {
    throw new InvalidRequestError("A tool call id is used by more than one tool call");
  }
  known.add(id);
}

function joinUserText(message: UserMessage): string {
  const texts: string[] = [];
  for (const part of message.content) {
    if (part.type !== "text") {
      throw new InvalidRequestError("The gateway adapter cannot send image parts");
    }
    texts.push(part.text);
  }
  return texts.join(TEXT_PART_SEPARATOR);
}

function toWireAssistantMessage(
  message: AssistantMessage,
  table: ToolNameTable,
): WireAssistantMessage {
  const content = message.content.map((part) => part.text).join(TEXT_PART_SEPARATOR);
  if (message.toolCalls.length === 0) {
    return { role: "assistant", content };
  }
  return {
    role: "assistant",
    // OpenAI allows null next to tool_calls, and an empty text block is rejected by some gateways.
    content: content === "" ? null : content,
    tool_calls: message.toolCalls.map((call) => toWireToolCall(call, table)),
  };
}

function toWireToolCall(call: ToolCall, table: ToolNameTable): WireToolCall {
  return {
    id: call.id,
    type: "function",
    function: { name: table.toWire(call.name), arguments: serializeArguments(call) },
  };
}

/**
 * History may predate the argument checks of the response mappers, so a value that cannot be
 * serialized (too deeply nested, a BigInt, a cycle) is turned into a typed refusal. The original
 * error is dropped on purpose: it can quote argument content.
 */
function serializeArguments(call: ToolCall): string {
  try {
    return JSON.stringify(call.arguments);
  } catch {
    throw new InvalidRequestError("Tool call arguments in the history cannot be serialized");
  }
}

function toWireToolMessage(message: ToolResultMessage, callIds: CallIds): WireToolMessage {
  if (!callIds.known.has(message.toolCallId)) {
    throw new InvalidRequestError("Tool result does not answer an earlier tool call");
  }
  if (callIds.answered.has(message.toolCallId)) {
    throw new InvalidRequestError("A tool call has more than one tool result");
  }
  callIds.answered.add(message.toolCallId);
  return {
    role: "tool",
    tool_call_id: message.toolCallId,
    content: message.isError ? `${TOOL_ERROR_PREFIX}${message.content}` : message.content,
  };
}
