import { z } from "zod";
import type { RequestFacts } from "../../../testing/scenarios.js";
import { WIRE_TOOL_NAME_PATTERN, decodeToolName } from "./wire-tool-names.js";

/**
 * Only the parts of an OpenAI-format request body the conformance cases look at. Everything else is
 * ignored, so a field the adapter adds later cannot break this reader.
 */
const contentPartSchema = z.object({ type: z.string(), text: z.string().optional() });

const messageSchema = z.object({
  role: z.string(),
  content: z.union([z.string(), z.array(contentPartSchema), z.null()]).optional(),
  tool_call_id: z.string().optional(),
});

const wireRequestSchema = z.object({
  messages: z.array(messageSchema),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
  response_format: z.object({ type: z.string() }).optional(),
});

type WireMessage = z.infer<typeof messageSchema>;

const JSON_SCHEMA_FORMAT = "json_schema";
const IMAGE_PART_TYPE = "image_url";
const TEXT_PART_TYPE = "text";

/**
 * Reduces a request body recorded by the mock gateway to the facts the conformance cases check.
 * Throws when the body is not a chat-completions request: that is a bug in the adapter, not a
 * fact to report.
 */
export function factsOfWireBody(body: unknown): RequestFacts {
  const wire = wireRequestSchema.parse(body);
  const userParts = wire.messages.filter((message) => message.role === "user").flatMap(partsOf);

  return {
    userTexts: userParts.flatMap((part) =>
      part.type === TEXT_PART_TYPE && part.text !== undefined ? [part.text] : [],
    ),
    toolNames: (wire.tools ?? []).map((tool) => internalNameOf(tool.function.name)),
    toolResultIds: wire.messages.flatMap((message) =>
      message.role === "tool" && message.tool_call_id !== undefined ? [message.tool_call_id] : [],
    ),
    hasResponseSchema: wire.response_format?.type === JSON_SCHEMA_FORMAT,
    imageCount: userParts.filter((part) => part.type === IMAGE_PART_TYPE).length,
  };
}

/**
 * The mock plays the gateway, so it rejects a tool name the real gateway would not accept instead
 * of decoding it: a dotted name on the wire is an adapter bug, not a fact to report.
 */
function internalNameOf(wireName: string): string {
  if (!WIRE_TOOL_NAME_PATTERN.test(wireName)) {
    throw new Error("A tool name on the wire has characters the gateway does not accept");
  }
  return decodeToolName(wireName);
}

/** Plain string content is one text part, so both wire shapes read the same. */
function partsOf(message: WireMessage): Array<z.infer<typeof contentPartSchema>> {
  const { content } = message;
  if (typeof content === "string") {
    return [{ type: TEXT_PART_TYPE, text: content }];
  }
  return content ?? [];
}
