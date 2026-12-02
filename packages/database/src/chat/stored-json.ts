import { RepositoryError, serializeBounded, type JsonObject, type Message } from "@anton/domain";
import { messageContentSchema, providerMetadataSchema } from "./message-content-schema.js";

/**
 * The text to store for a message. `serializeBounded` runs first: it rejects
 * cycles and oversized values, so Zod never walks a hostile object. The shape
 * is checked on the parsed copy of that same text, so what is validated is
 * exactly what is stored. The domain type cannot be trusted at runtime, and a
 * caller's mistake is `invalid_message`, not a `corrupt_row` found on the next read.
 */
export function serializeMessage(message: Message): string {
  const text = serializeBounded(message, "message");
  assertShape(messageContentSchema.safeParse(JSON.parse(text)).success);
  return text;
}

/** The text to store for provider metadata, or null for none. Same rules as `serializeMessage`. */
export function serializeMetadata(metadata: JsonObject | null): string | null {
  if (metadata === null) {
    return null;
  }
  const text = serializeBounded(metadata, "metadata");
  assertShape(providerMetadataSchema.safeParse(JSON.parse(text)).success);
  return text;
}

function assertShape(valid: boolean): void {
  if (!valid) {
    throw new RepositoryError("invalid_message");
  }
}
