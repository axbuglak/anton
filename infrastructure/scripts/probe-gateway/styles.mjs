// The two public protocol families the gateway might speak. The probe tries both and records which
// one answers. Request shapes follow each vendor's published API. Nothing here is a claim about
// the IBM gateway: a path or field that the gateway rejects shows up in the report as rejected.

const MAX_TOKENS = 300;
const ANTHROPIC_VERSION = "2023-06-01";

export const TEXT_PROMPT = "Reply with exactly one word: pong";
export const TOOL_PROMPT = "What time is it in Berlin? Use the tool.";
export const PARALLEL_TOOL_PROMPT =
  "What time is it in Berlin and in Tokyo? Call the tool once for each city, in the same turn.";
export const STRUCTURED_PROMPT = "What is the capital of France? Answer with the required format.";
export const IMAGE_PROMPT = "What color is this image? Answer with one word.";
export const TOOL_RESULT_TEXT = JSON.stringify({ time: "2025-01-01T12:00:00+01:00" });

const TIME_TOOL = {
  name: "get_current_time",
  description: "Returns the current time in a city.",
  schema: {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  },
};

const CAPITAL_TOOL = {
  name: "record_capital",
  description: "Records the capital city of a country.",
  schema: {
    type: "object",
    properties: { city: { type: "string" }, country: { type: "string" } },
    required: ["city", "country"],
    additionalProperties: false,
  },
};

function userTurn(prompt) {
  return { role: "user", content: prompt };
}

const openAiStyle = {
  id: "openai",
  label: "OpenAI-style",
  textPaths: ["v1/chat/completions", "chat/completions"],

  headers(apiKey) {
    return { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  },

  text: (model) => ({ model, messages: [userTurn(TEXT_PROMPT)] }),
  stream: (model) => ({ model, messages: [userTurn(TEXT_PROMPT)], stream: true }),

  tool: (model, prompt, turns = []) => ({
    model,
    messages: [userTurn(prompt), ...turns],
    tools: [
      {
        type: "function",
        function: {
          name: TIME_TOOL.name,
          description: TIME_TOOL.description,
          parameters: TIME_TOOL.schema,
        },
      },
    ],
  }),

  toolResultTurns: (toolCalls, resultText) =>
    toolCalls.map((call) => ({ role: "tool", tool_call_id: call.id, content: resultText })),

  structured: (model) => ({
    model,
    messages: [userTurn(STRUCTURED_PROMPT)],
    response_format: {
      type: "json_schema",
      json_schema: { name: CAPITAL_TOOL.name, strict: true, schema: CAPITAL_TOOL.schema },
    },
  }),

  image: (model, base64Png) => ({
    model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: IMAGE_PROMPT },
          { type: "image_url", image_url: { url: `data:image/png;base64,${base64Png}` } },
        ],
      },
    ],
  }),

  parse(json) {
    const choice = json?.choices?.[0];
    const message = choice?.message;
    return {
      text: typeof message?.content === "string" ? message.content : "",
      toolCalls: (message?.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function?.name,
        arguments: call.function?.arguments,
      })),
      finishReason: choice?.finish_reason,
      usageKeys: Object.keys(json?.usage ?? {}),
      assistantTurn: message,
    };
  },
};

const anthropicStyle = {
  id: "anthropic",
  label: "Anthropic Messages-style",
  textPaths: ["v1/messages", "messages"],

  // The version header is part of the public Anthropic protocol. The bearer token is the
  // credential the user told us the gateway takes.
  headers(apiKey) {
    return {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
    };
  },

  text: (model) => ({ model, max_tokens: MAX_TOKENS, messages: [userTurn(TEXT_PROMPT)] }),
  stream: (model) => ({
    model,
    max_tokens: MAX_TOKENS,
    messages: [userTurn(TEXT_PROMPT)],
    stream: true,
  }),

  tool: (model, prompt, turns = []) => ({
    model,
    max_tokens: MAX_TOKENS,
    messages: [userTurn(prompt), ...turns],
    tools: [
      { name: TIME_TOOL.name, description: TIME_TOOL.description, input_schema: TIME_TOOL.schema },
    ],
  }),

  toolResultTurns: (toolCalls, resultText) => [
    {
      role: "user",
      content: toolCalls.map((call) => ({
        type: "tool_result",
        tool_use_id: call.id,
        content: resultText,
      })),
    },
  ],

  // This protocol has no response-schema field, so structured output is a forced tool call.
  structured: (model) => ({
    model,
    max_tokens: MAX_TOKENS,
    messages: [userTurn(STRUCTURED_PROMPT)],
    tools: [
      {
        name: CAPITAL_TOOL.name,
        description: CAPITAL_TOOL.description,
        input_schema: CAPITAL_TOOL.schema,
      },
    ],
    tool_choice: { type: "tool", name: CAPITAL_TOOL.name },
  }),

  image: (model, base64Png) => ({
    model,
    max_tokens: MAX_TOKENS,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: base64Png } },
          { type: "text", text: IMAGE_PROMPT },
        ],
      },
    ],
  }),

  parse(json) {
    const blocks = Array.isArray(json?.content) ? json.content : [];
    return {
      text: blocks
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join(""),
      toolCalls: blocks
        .filter((block) => block.type === "tool_use")
        .map((block) => ({ id: block.id, name: block.name, arguments: block.input })),
      finishReason: json?.stop_reason,
      usageKeys: Object.keys(json?.usage ?? {}),
      assistantTurn: { role: "assistant", content: blocks },
    };
  },
};

export const STYLES = [openAiStyle, anthropicStyle];

/** Tool arguments arrive as a JSON string in one family and as an object in the other. */
export function argumentsAsObject(toolCall) {
  if (typeof toolCall.arguments !== "string") {
    return toolCall.arguments;
  }
  try {
    return JSON.parse(toolCall.arguments);
  } catch {
    return undefined;
  }
}
