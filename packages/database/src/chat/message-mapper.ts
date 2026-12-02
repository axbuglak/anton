import { CorruptRowError, MESSAGE_STATUSES, type StoredMessage } from "@anton/domain";
import { z } from "zod";
import { messageContentSchema, providerMetadataSchema } from "./message-content-schema.js";
import {
  isoUtcTimestampSchema,
  readColumn,
  readJsonColumn,
  rowIdOf,
  type SqlRow,
} from "./row-columns.js";

const MESSAGE_ROLES = ["system", "user", "assistant", "tool"] as const;

const idSchema = z.string().startsWith("msg_");
const conversationIdSchema = z.string().startsWith("conv_");
const sequenceSchema = z.number().int().positive();
const roleSchema = z.enum(MESSAGE_ROLES);
const statusSchema = z.enum(MESSAGE_STATUSES);

export function mapMessageRow(row: SqlRow): StoredMessage {
  const message = readJsonColumn(row, "content_json", messageContentSchema, "message");
  // The role column is the queryable copy: a disagreement means one of them was edited.
  if (message.role !== readColumn(row, "role", roleSchema)) {
    throw new CorruptRowError(rowIdOf(row), "role");
  }
  return {
    id: readColumn(row, "id", idSchema),
    conversationId: readColumn(row, "conversation_id", conversationIdSchema),
    sequence: readColumn(row, "sequence", sequenceSchema),
    message,
    status: readColumn(row, "status", statusSchema),
    providerMetadata: readProviderMetadata(row),
    createdAt: readColumn(row, "created_at", isoUtcTimestampSchema),
  };
}

function readProviderMetadata(row: SqlRow): StoredMessage["providerMetadata"] {
  if (row["provider_metadata_json"] === null) {
    return null;
  }
  return readJsonColumn(row, "provider_metadata_json", providerMetadataSchema, "metadata");
}
