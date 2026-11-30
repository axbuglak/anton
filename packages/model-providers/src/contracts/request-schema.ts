import type { JsonValue } from "@anton/domain";
import { z } from "zod";

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const jsonObjectSchema = z.record(z.string(), jsonValueSchema);

const textPartSchema = z.object({ type: z.literal("text"), text: z.string() });

const imagePartSchema = z.object({
  type: z.literal("image"),
  reference: z.string().min(1),
  mediaType: z.string().regex(/^image\//),
});

const toolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: jsonObjectSchema,
});

const messageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: z.string() }),
  z.object({
    role: z.literal("user"),
    content: z.array(z.union([textPartSchema, imagePartSchema])),
  }),
  z.object({
    role: z.literal("assistant"),
    content: z.array(textPartSchema),
    toolCalls: z.array(toolCallSchema),
  }),
  z.object({
    role: z.literal("tool"),
    toolCallId: z.string().min(1),
    content: z.string(),
    isError: z.boolean(),
  }),
]);

const toolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: jsonObjectSchema,
});

/** Validates a request at a boundary, such as a test fixture or a future HTTP entry point. */
export const modelRequestSchema = z.object({
  messages: z.array(messageSchema).min(1),
  tools: z.array(toolDefinitionSchema).optional(),
  responseSchema: jsonObjectSchema.optional(),
  limits: z.object({ maxOutputTokens: z.number().int().positive().optional() }).optional(),
});
