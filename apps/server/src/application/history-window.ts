import type { AssistantMessage, Message, StoredMessage } from "@anton/domain";
import { HISTORY_MAX_CHARACTERS, HISTORY_WINDOW_MESSAGES } from "./chat-limits.js";

export interface HistoryOptions {
  readonly maxMessages?: number;
  readonly maxCharacters?: number;
}

/**
 * Prompt history from stored messages in sequence order. Keeps user messages of any status and
 * assistant messages with status complete; drops other assistant rows and system/tool rows. The
 * newest message is always kept; the character cap sums text lengths from newest backwards; leading
 * non-user messages are dropped last.
 *
 * Consecutive user messages (left by a failed turn) are not merged: providers accept them and
 * merging would rewrite what the user sent. The returned messages are the stored objects, not copies.
 */
export function buildHistory(
  stored: readonly StoredMessage[],
  options: HistoryOptions = {},
): Message[] {
  const maxMessages = options.maxMessages ?? HISTORY_WINDOW_MESSAGES;
  const maxCharacters = options.maxCharacters ?? HISTORY_MAX_CHARACTERS;

  const eligible = stored.filter(isPromptEligible).map((row) => row.message);
  const recent = maxMessages > 0 ? eligible.slice(-maxMessages) : [];
  return dropLeadingNonUser(withinCharacterCap(recent, maxCharacters));
}

function isPromptEligible(row: StoredMessage): boolean {
  if (row.message.role === "user") {
    return true;
  }
  return row.message.role === "assistant" && row.status === "complete" && hasContent(row.message);
}

// An empty assistant message is useless context, and some gateways reject it in the history.
function hasContent(message: AssistantMessage): boolean {
  return message.toolCalls.length > 0 || message.content.some((part) => part.text !== "");
}

function withinCharacterCap(messages: readonly Message[], maxCharacters: number): Message[] {
  let total = 0;
  let firstKept = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) {
      break;
    }
    total += textLength(message);
    // The newest message stays even over the cap: a prompt without it would not answer the user.
    const isNewest = index === messages.length - 1;
    if (!isNewest && total > maxCharacters) {
      break;
    }
    firstKept = index;
  }
  return messages.slice(firstKept);
}

function textLength(message: Message): number {
  if (message.role === "system" || message.role === "tool") {
    return message.content.length;
  }
  return message.content.reduce(
    (sum, part) => sum + (part.type === "text" ? part.text.length : 0),
    0,
  );
}

function dropLeadingNonUser(messages: Message[]): Message[] {
  const firstUser = messages.findIndex((message) => message.role === "user");
  return firstUser === -1 ? [] : messages.slice(firstUser);
}
