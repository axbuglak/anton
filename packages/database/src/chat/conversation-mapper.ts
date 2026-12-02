import type { Conversation } from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn, type SqlRow } from "./row-columns.js";

const idSchema = z.string().startsWith("conv_");

export function mapConversationRow(row: SqlRow): Conversation {
  return {
    id: readColumn(row, "id", idSchema),
    title: readColumn(row, "title", z.string()),
    createdAt: readColumn(row, "created_at", isoUtcTimestampSchema),
    updatedAt: readColumn(row, "updated_at", isoUtcTimestampSchema),
    archivedAt: readColumn(row, "archived_at", isoUtcTimestampSchema.nullable()),
  };
}
