import {
  CorruptRowError,
  RUN_ERROR_CODE_VALUES,
  RUN_STATUSES,
  RETRIEVAL_SOURCE_TYPES,
  RUN_TRANSITION_REASONS,
  type Run,
  type RunSource,
  type RunTransitionRecord,
  type Usage,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn, rowIdOf, type SqlRow } from "./row-columns.js";

const idSchema = z.string().startsWith("run_");
const conversationIdSchema = z.string().startsWith("conv_");
const messageIdSchema = z.string().startsWith("msg_");
const statusSchema = z.enum(RUN_STATUSES);
const errorCodeSchema = z.enum(RUN_ERROR_CODE_VALUES);
const finishReasonSchema = z.enum(["stop", "length"]);
const tokenCountSchema = z.number().int().nonnegative();
const costSchema = z.number().nonnegative();
const sequenceSchema = z.number().int().positive();
const reasonSchema = z.enum(RUN_TRANSITION_REASONS);

export const RUN_COLUMNS =
  "id, conversation_id, status, provider_id, model_id, user_message_id, assistant_message_id, " +
  "started_at, updated_at, completed_at, error_code, error_retryable, finish_reason, " +
  "input_tokens, output_tokens, cost_usd";

export const TRANSITION_COLUMNS = "run_id AS id, sequence, from_status, to_status, at, reason";

export function mapRunRow(row: SqlRow): Run {
  return {
    id: readColumn(row, "id", idSchema),
    conversationId: readColumn(row, "conversation_id", conversationIdSchema),
    status: readColumn(row, "status", statusSchema),
    providerId: readColumn(row, "provider_id", z.string().min(1)),
    modelId: readColumn(row, "model_id", z.string().min(1).nullable()),
    userMessageId: readColumn(row, "user_message_id", messageIdSchema.nullable()),
    assistantMessageId: readColumn(row, "assistant_message_id", messageIdSchema.nullable()),
    startedAt: readColumn(row, "started_at", isoUtcTimestampSchema),
    updatedAt: readColumn(row, "updated_at", isoUtcTimestampSchema),
    completedAt: readColumn(row, "completed_at", isoUtcTimestampSchema.nullable()),
    errorCode: readColumn(row, "error_code", errorCodeSchema.nullable()),
    errorRetryable: readRetryable(row),
    finishReason: readColumn(row, "finish_reason", finishReasonSchema.nullable()),
    usage: readUsage(row),
  };
}

// SQLite stores a boolean as 0 or 1.
function readRetryable(row: SqlRow): boolean | null {
  const stored = readColumn(
    row,
    "error_retryable",
    z.union([z.literal(0), z.literal(1)]).nullable(),
  );
  return stored === null ? null : stored === 1;
}

function readUsage(row: SqlRow): Usage | null {
  const inputTokens = readColumn(row, "input_tokens", tokenCountSchema.nullable());
  const outputTokens = readColumn(row, "output_tokens", tokenCountSchema.nullable());
  const costUsd = readColumn(row, "cost_usd", costSchema.nullable());
  if (inputTokens === null || outputTokens === null) {
    // The table's CHECKs make a lone count or a cost without counts impossible, so this is damage.
    if (inputTokens !== null || outputTokens !== null || costUsd !== null) {
      throw new CorruptRowError(rowIdOf(row), "input_tokens");
    }
    return null;
  }
  return costUsd === null ? { inputTokens, outputTokens } : { inputTokens, outputTokens, costUsd };
}

/** Expects the run id selected as `id`, so a corrupt row is reported by the shared helpers. */
export function mapTransitionRow(row: SqlRow): RunTransitionRecord {
  return {
    runId: readColumn(row, "id", idSchema),
    sequence: readColumn(row, "sequence", sequenceSchema),
    from: readColumn(row, "from_status", statusSchema.nullable()),
    to: readColumn(row, "to_status", statusSchema),
    at: readColumn(row, "at", isoUtcTimestampSchema),
    reason: readColumn(row, "reason", reasonSchema),
  };
}

export function mapSourceRow(row: SqlRow): RunSource {
  return {
    runId: readColumn(row, "run_id", idSchema),
    ordinal: readColumn(row, "ordinal", sequenceSchema),
    sourceType: readColumn(row, "source_type", z.enum(RETRIEVAL_SOURCE_TYPES)),
    sourceRef: readColumn(row, "source_ref", z.string().min(1)),
    chunkId: readColumn(row, "chunk_id", z.string().startsWith("chk_").nullable()),
    contentHash: readColumn(row, "content_hash", z.string().length(64).nullable()),
  };
}
