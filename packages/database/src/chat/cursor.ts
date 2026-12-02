import { RepositoryError } from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema } from "./row-columns.js";

// A cursor is opaque to callers but is still input: a tampered one must fail
// as `invalid_cursor` and never reach SQL or an error message.
const MAX_CURSOR_LENGTH = 512;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_ID_LENGTH = 128;

const conversationCursorSchema = z.strictObject({
  updatedAt: isoUtcTimestampSchema,
  id: z.string().min(6).max(MAX_ID_LENGTH).startsWith("conv_"),
});

const messageCursorSchema = z.strictObject({
  sequence: z.number().int().positive(),
});

export type ConversationCursor = z.infer<typeof conversationCursorSchema>;

export function encodeConversationCursor(position: ConversationCursor): string {
  return encode(position);
}

export function decodeConversationCursor(raw: string): ConversationCursor {
  return decode(raw, conversationCursorSchema);
}

export function encodeMessageCursor(sequence: number): string {
  return encode({ sequence });
}

export function decodeMessageCursor(raw: string): number {
  return decode(raw, messageCursorSchema).sequence;
}

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decode<T>(raw: string, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(parseBase64urlJson(raw));
  if (!parsed.success) {
    throw invalidCursor();
  }
  return parsed.data;
}

function parseBase64urlJson(raw: string): unknown {
  if (typeof raw !== "string" || raw.length > MAX_CURSOR_LENGTH || !BASE64URL_PATTERN.test(raw)) {
    throw invalidCursor();
  }
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
}

function invalidCursor(): RepositoryError {
  return new RepositoryError("invalid_cursor");
}
