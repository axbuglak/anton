import type { JsonObject, JsonValue, Message } from "@anton/domain";
import { z } from "zod";

// Duplicated from the provider request schema on purpose: the database package
// must not depend on model-providers. The `ZodType<Message>` annotation turns a
// change to the domain type into a compile error here.
//
// The schema allows exactly what the domain `Message` type allows. Rules that
// are stricter than the type (non-empty ids, an `image/` media type) would make
// a type-valid message fail on write or read as if it were corrupt. Strictness
// here is only `strictObject`, which rejects properties the type does not have.
// No per-field length limits either: the write path bounds the whole message
// (`serializeBounded`), and a tighter read limit would make a stored message
// unreadable.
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

const jsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), jsonValueSchema);

const textPartSchema = z.strictObject({ type: z.literal("text"), text: z.string() });

const imagePartSchema = z.strictObject({
  type: z.literal("image"),
  reference: z.string(),
  mediaType: z.string(),
});

const toolCallSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  arguments: jsonObjectSchema,
});

export const messageContentSchema: z.ZodType<Message> = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("system"), content: z.string() }),
  z.strictObject({
    role: z.literal("user"),
    content: z.array(z.union([textPartSchema, imagePartSchema])),
  }),
  z.strictObject({
    role: z.literal("assistant"),
    content: z.array(textPartSchema),
    toolCalls: z.array(toolCallSchema),
  }),
  z.strictObject({
    role: z.literal("tool"),
    toolCallId: z.string(),
    content: z.string(),
    isError: z.boolean(),
  }),
]);

export const providerMetadataSchema: z.ZodType<JsonObject | null> = jsonObjectSchema.nullable();
