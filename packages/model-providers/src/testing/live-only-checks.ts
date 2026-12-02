import { assistantMessage, systemMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { JsonObject } from "@anton/domain";
import { InvalidRequestError } from "../contracts/index.js";
import type { ModelRequest } from "../contracts/index.js";
import { ECHO_TOOL } from "./conformance-tools.js";
import { askRequest, expectAnswerFitsSchema, expectNonEmptyText } from "./live-verifications.js";
import { textOfMessage } from "./conformance-helpers.js";
import { requireThat } from "./live-assertions.js";
import type { LiveVerify } from "./scenarios.js";

/**
 * Checks that have no scripted counterpart: they answer an open question of ADR-0010 or ADR-0007
 * that only the real gateway can settle. They are plain `LiveVerify` functions, so the same dry run
 * that covers the shared cases covers them.
 */

export const NESTED_SCHEMA_REJECTED =
  "nested strict schema rejected by gateway: see ADR-0010 open item";

const NESTED_PROMPT = "Describe Berlin: its name, its country and the coordinates of its centre.";
const HISTORY_PROMPT = "Use the tool to echo the word ping.";
const HISTORY_FOLLOW_UP = "Thanks. Now say done in one word.";
const SYSTEM_PROMPT = "You answer with exactly one word.";
const SYSTEM_QUESTION = "What colour is the sky on a clear day?";
const SMALL_OUTPUT_LIMIT = 50;
const HISTORY_CALL = { id: "call_history_1", name: ECHO_TOOL.name, arguments: { text: "ping" } };

/** Two levels of nesting under `strict`: the gateway has only been verified on a flat schema. */
export const NESTED_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    city: { type: "string" },
    location: {
      type: "object",
      properties: {
        country: { type: "string" },
        coordinates: {
          type: "object",
          properties: { latitude: { type: "number" }, longitude: { type: "number" } },
          required: ["latitude", "longitude"],
          additionalProperties: false,
        },
      },
      required: ["country", "coordinates"],
      additionalProperties: false,
    },
  },
  required: ["city", "location"],
  additionalProperties: false,
};

/** A rejection is reported as the open item it answers, so the run points at the ADR. */
export const liveNestedStructuredOutput: LiveVerify = async (provider) => {
  const request: ModelRequest = { ...askRequest(NESTED_PROMPT), responseSchema: NESTED_SCHEMA };
  try {
    expectAnswerFitsSchema(await provider.generate(request), NESTED_SCHEMA);
  } catch (error) {
    if (error instanceof InvalidRequestError) {
      throw new Error(NESTED_SCHEMA_REJECTED, { cause: error });
    }
    throw error;
  }
};

/**
 * A history that holds a tool call and its result, sent with no tools declared. Bedrock or
 * Anthropic may refuse it, and the adapter sends it as is (ADR-0010). Both outcomes are acceptable
 * and the one that happened is recorded, so the ADR can be updated from the report.
 */
export const liveToolHistoryWithoutTools: LiveVerify = async (provider, context) => {
  const request: ModelRequest = {
    messages: [
      userMessage(HISTORY_PROMPT),
      assistantMessage("", [HISTORY_CALL]),
      toolResultMessage(HISTORY_CALL.id, JSON.stringify(HISTORY_CALL.arguments)),
      userMessage(HISTORY_FOLLOW_UP),
    ],
  };
  try {
    const response = await provider.generate(request);
    expectNonEmptyText(textOfMessage(response.message), "the answer");
    await context.annotate("tool history without declared tools: accepted by the gateway");
  } catch (error) {
    // Any other error kind (auth, timeout, malformed answer) is a real failure and propagates.
    if (!(error instanceof InvalidRequestError)) {
      throw error;
    }
    await context.annotate(
      "tool history without declared tools: rejected as an invalid request",
      "warning",
    );
  }
};

/** The two request fields no fixture covers yet (ADR-0008 open items): a system role and a token cap. */
export const liveSystemRoleAndTokenLimit: LiveVerify = async (provider) => {
  const response = await provider.generate({
    messages: [systemMessage(SYSTEM_PROMPT), userMessage(SYSTEM_QUESTION)],
    limits: { maxOutputTokens: SMALL_OUTPUT_LIMIT },
  });

  requireThat(
    response.finishReason === "stop" || response.finishReason === "length",
    "the answer ends normally or at the cap",
  );
  expectNonEmptyText(textOfMessage(response.message), "the answer");
  requireThat(
    response.usage.outputTokens <= SMALL_OUTPUT_LIMIT,
    "the answer must not exceed the output cap",
  );
};
