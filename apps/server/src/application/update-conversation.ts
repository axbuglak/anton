import type { Conversation, ConversationPatch, ConversationRepository } from "@anton/domain";

/**
 * Renames and archives in one step. The repository applies the patch atomically, so a failure
 * on either field leaves the conversation as it was.
 */
export function updateConversation(
  conversations: ConversationRepository,
  id: string,
  patch: ConversationPatch,
): Conversation {
  return conversations.update(id, patch);
}
