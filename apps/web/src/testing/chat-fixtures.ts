import type { ConversationDto, MessageDto } from "@anton/shared";
import { TEST_CONVERSATION_ID } from "./events.js";

export function conversationDto(overrides: Partial<ConversationDto> = {}): ConversationDto {
  return {
    id: TEST_CONVERSATION_ID,
    title: "Test",
    createdAt: "2026-01-02T03:04:05.000Z",
    updatedAt: "2026-01-02T03:04:05.000Z",
    archivedAt: null,
    activeRunId: null,
    retrievalEnabled: null,
    ...overrides,
  };
}

export function messageDto(overrides: Partial<MessageDto> & { readonly id: string }): MessageDto {
  return {
    conversationId: TEST_CONVERSATION_ID,
    sequence: 1,
    role: "user",
    status: "complete",
    text: "Hi",
    toolCalls: [],
    toolResult: null,
    createdAt: "2026-01-02T03:04:05.000Z",
    ...overrides,
  };
}
