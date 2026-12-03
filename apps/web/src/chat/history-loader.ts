import type { ApiClient } from "@anton/api-client";
import type { MessageDto } from "@anton/shared";
import type { ChatMessage } from "./chat-types.js";
import { HISTORY_PAGE_LIMIT, MAX_HISTORY_PAGES, MAX_RENDERED_MESSAGES } from "./limits.js";

// System and tool rows are not part of the visible conversation. Neither is a finished assistant
// round that only requested tools: its text is empty, and a bubble for it would show nothing but
// would look live to a reattach (which marks assistant rows of the turn as streaming).
function toChatMessage({ id, role, status, text }: MessageDto): ChatMessage | null {
  if (role !== "user" && role !== "assistant") return null;
  if (role === "assistant" && status === "complete" && text === "") return null;
  return { key: id, id, role, status, text };
}

/**
 * Loads a conversation's messages oldest first. Follows cursors up to MAX_HISTORY_PAGES and keeps
 * at most MAX_RENDERED_MESSAGES (the newest of what was loaded), setting `trimmed` when anything
 * was left out. Rejects with the signal's reason when aborted.
 *
 * Pages run oldest to newest, so a conversation that hits the page cap is missing its NEWEST
 * messages until the server offers a tail parameter (to be recorded for P2-08). A cursor or
 * message id that repeats means the chain is broken: loading stops there and `trimmed` is set,
 * so the list never holds two rows with the same React key.
 */
export async function loadHistory(
  api: ApiClient,
  conversationId: string,
  signal: AbortSignal,
): Promise<{ messages: ChatMessage[]; trimmed: boolean }> {
  const messages: ChatMessage[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let trimmed = false;

  for (let pagesRead = 1; ; pagesRead += 1) {
    signal.throwIfAborted();
    const page = await api.listMessages(conversationId, {
      limit: HISTORY_PAGE_LIMIT,
      signal,
      ...(cursor === undefined ? {} : { cursor }),
    });
    signal.throwIfAborted();
    let repeatedId = false;
    for (const item of page.items) {
      if (seenIds.has(item.id)) {
        repeatedId = true;
        continue;
      }
      seenIds.add(item.id);
      const message = toChatMessage(item);
      if (message !== null) messages.push(message);
    }
    const { nextCursor } = page;
    if (nextCursor === null) break;
    if (repeatedId || seenCursors.has(nextCursor) || nextCursor === cursor) {
      trimmed = true;
      break;
    }
    if (pagesRead >= MAX_HISTORY_PAGES) {
      trimmed = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (messages.length > MAX_RENDERED_MESSAGES) {
    return { messages: messages.slice(-MAX_RENDERED_MESSAGES), trimmed: true };
  }
  return { messages, trimmed };
}
