import type { Conversation, ContentPart, Message, StoredMessage } from "@anton/domain";
import type { ConversationDto, MessageDto } from "@anton/shared";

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
