import type { Conversation, ContentPart, Message, Run, StoredMessage, Usage } from "@anton/domain";
import { safeRunError } from "@anton/shared";
import type { ConversationDto, MessageDto, RunDto } from "@anton/shared";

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
  };
}

export function toMessageDto(stored: StoredMessage): MessageDto {
  return {
    id: stored.id,
    conversationId: stored.conversationId,
    sequence: stored.sequence,
    role: stored.message.role,
    status: stored.status,
    text: visibleText(stored.message),
    createdAt: stored.createdAt,
  };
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
export function toRunDto(run: Run): RunDto {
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
