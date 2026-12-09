import type { Redactor } from "@anton/agent-runtime";
import type {
  Conversation,
  ContentPart,
  Message,
  Run,
  RunSource,
  StoredMessage,
  ToolCall,
  ToolExecution,
  ToolResultMessage,
  Usage,
} from "@anton/domain";
import {
  isToolId,
  MAX_TOOL_PREVIEW_CHARS,
  safeRunError,
  TOOL_RESULT_STATUSES,
} from "@anton/shared";
import type {
  ConversationDto,
  MessageDto,
  RunDto,
  ToolCallDto,
  ToolResultDto,
} from "@anton/shared";

/** Explicit field-by-field copies: a new domain field must never reach a client by accident. */
export function toConversationDto(
  conversation: Conversation,
  activeRunId: string | null,
): ConversationDto {
  return {
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    archivedAt: conversation.archivedAt,
    activeRunId,
    retrievalEnabled: conversation.retrievalEnabled,
  };
}

/**
 * What a tool preview needs from the server. The redactor is the one the logs and the model request
 * use, so a secret masked there is masked here. `findExecution` reads the audit row for the timing.
 */
export interface ToolPreviewContext {
  readonly redact: Redactor;
  readonly findExecution: (id: string) => ToolExecution | null;
}

export function toMessageDto(stored: StoredMessage, preview: ToolPreviewContext): MessageDto {
  return {
    id: stored.id,
    conversationId: stored.conversationId,
    sequence: stored.sequence,
    role: stored.message.role,
    status: stored.status,
    text: visibleText(stored.message),
    toolCalls:
      stored.message.role === "assistant" ? toToolCallDtos(stored.message.toolCalls, preview) : [],
    toolResult:
      stored.message.role === "tool" ? toToolResultDto(stored, stored.message, preview) : null,
    createdAt: stored.createdAt,
  };
}

// Redact first, cut second: a cut in the middle of a secret would leave a piece the masks no longer match.
function previewOf(text: string, redact: Redactor): string {
  const redacted = redact(text);
  if (redacted.length <= MAX_TOOL_PREVIEW_CHARS) return redacted;
  let end = MAX_TOOL_PREVIEW_CHARS - TRUNCATED_SUFFIX.length;
  // Never cut between the halves of a surrogate pair.
  if (isHighSurrogate(redacted.charCodeAt(end - 1))) end -= 1;
  return `${redacted.slice(0, end)}${TRUNCATED_SUFFIX}`;
}

const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_START && code <= HIGH_SURROGATE_END;
}

const TRUNCATED_SUFFIX = "… [cut]";

function toToolCallDtos(calls: readonly ToolCall[], preview: ToolPreviewContext): ToolCallDto[] {
  return calls.map((call) => ({
    id: call.id,
    // A name that is not shaped like a tool ID is the model's own text: it is not echoed.
    toolName: isToolId(call.name) ? call.name : null,
    argumentsPreview: previewOf(JSON.stringify(call.arguments), preview.redact),
  }));
}

function toToolResultDto(
  stored: StoredMessage,
  message: ToolResultMessage,
  preview: ToolPreviewContext,
): ToolResultDto {
  const meta = stored.providerMetadata;
  const executionId = typeof meta?.toolExecutionId === "string" ? meta.toolExecutionId : null;
  const execution = executionId === null ? null : preview.findExecution(executionId);
  const outcome = meta?.outcome;
  const status = TOOL_RESULT_STATUSES.find((known) => known === outcome) ?? "failed";
  return {
    toolCallId: message.toolCallId,
    status,
    durationMs: execution === null ? null : durationOf(execution),
    preview: previewOf(resultBody(message.content), preview.redact),
  };
}

function durationOf(execution: ToolExecution): number | null {
  if (execution.completedAt === null) return null;
  const elapsed = Date.parse(execution.completedAt) - Date.parse(execution.startedAt);
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : null;
}

const FRAME_DATA_PATTERN = /<data>\n([\s\S]*)\n<\/data>/;

/** Shows the data inside the untrusted-result frame, not the frame text the model reads. */
function resultBody(content: string): string {
  return FRAME_DATA_PATTERN.exec(content)?.[1] ?? content;
}

// System prompts and tool results are internal context, not chat text, so clients get "".
function visibleText(message: Message): string {
  if (message.role === "user" || message.role === "assistant") {
    return joinTextParts(message.content);
  }
  return "";
}

function joinTextParts(parts: readonly ContentPart[]): string {
  return parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/**
 * Leaves out the provider id, the model id and the transition history. The error text comes from
 * the fixed table for its code, never from a stored value.
 */
export function toRunDto(run: Run, sources: readonly RunSource[] = []): RunDto {
  return {
    id: run.id,
    conversationId: run.conversationId,
    status: run.status,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
    error: toRunErrorDto(run),
    finishReason: run.finishReason,
    usage: run.usage === null ? null : toUsageDto(run.usage),
    userMessageId: run.userMessageId,
    assistantMessageId: run.assistantMessageId,
    // Field by field: a new source column must never reach a client by accident.
    sources: sources.map((source) => ({
      type: source.sourceType,
      ref: source.sourceRef,
      chunkId: source.chunkId,
      contentHash: source.contentHash,
    })),
  };
}

function toRunErrorDto(run: Run): RunDto["error"] {
  if (run.errorCode === null) {
    return null;
  }
  // A stored failure always has `errorRetryable`; a missing one is treated as not retryable.
  return safeRunError(run.errorCode, run.errorRetryable ?? false);
}

function toUsageDto(usage: Usage): NonNullable<RunDto["usage"]> {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
  };
}
