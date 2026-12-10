import type { ApiClient } from "@anton/api-client";
import type { MessageDto, ToolResultDto } from "@anton/shared";
import type { ChatMessage, ToolActivityItem } from "./chat-types.js";
import { toolStatusOf } from "./tool-status.js";
import { HISTORY_PAGE_LIMIT, MAX_HISTORY_PAGES, MAX_RENDERED_MESSAGES } from "./limits.js";

/** A provider call id is only unique within one turn, so a result is keyed by its assistant row. */
function resultKey(assistantId: string, callId: string): string {
  return `${assistantId}:${callId}`;
}

function toActivityItem(
  assistantId: string,
  call: MessageDto["toolCalls"][number],
  results: ReadonlyMap<string, ToolResultDto>,
  isPaused: boolean,
): ToolActivityItem {
  const result = results.get(resultKey(assistantId, call.id));
  return {
    key: call.id,
    toolName: call.toolName,
    // A call with no saved result never finished (the process stopped): it reads as failed, except
    // when its run is still paused for approval (the newest round of a paused run waits).
    status: result === undefined ? (isPaused ? "waiting" : "failed") : toolStatusOf(result.status),
    durationMs: result?.durationMs ?? null,
    argumentsPreview: call.argumentsPreview,
    resultPreview: result?.preview ?? null,
  };
}

// System rows are not part of the visible conversation, and a tool row is shown through the
// assistant row that requested it. A finished assistant round with neither text nor tool calls
// has nothing to show, and a bubble for it would look live to a reattach (which marks assistant
// rows of the turn as streaming).
function toChatMessage(
  { id, role, status, text, toolCalls }: MessageDto,
  results: ReadonlyMap<string, ToolResultDto>,
  isPausedRound: boolean,
): ChatMessage | null {
  if (role !== "user" && role !== "assistant") return null;
  if (role === "assistant" && status === "complete" && text === "" && toolCalls.length === 0) {
    return null;
  }
  const activity = toolCalls.map((call) => toActivityItem(id, call, results, isPausedRound));
  return {
    key: id,
    id,
    role,
    status,
    text,
    ...(activity.length === 0 ? {} : { toolCalls: activity }),
  };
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
  options: { readonly pausedRun?: boolean } = {},
): Promise<{ messages: ChatMessage[]; trimmed: boolean }> {
  const rows: MessageDto[] = [];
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
      rows.push(item);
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

  // A result can sit on a later page than its call, so the rows are joined after all are read.
  // A result belongs to the nearest preceding assistant row that holds its call id.
  const results = new Map<string, ToolResultDto>();
  const latestHolder = new Map<string, string>();
  for (const row of rows) {
    for (const call of row.toolCalls) latestHolder.set(call.id, row.id);
    const holder =
      row.toolResult === null ? undefined : latestHolder.get(row.toolResult.toolCallId);
    if (row.toolResult !== null && holder !== undefined) {
      results.set(resultKey(holder, row.toolResult.toolCallId), row.toolResult);
    }
  }
  // Only the newest assistant round with tool calls can be the paused one.
  const pausedRoundId = options.pausedRun
    ? rows.findLast((row) => row.role === "assistant" && row.toolCalls.length > 0)?.id
    : undefined;
  const messages = rows.flatMap(
    (row) => toChatMessage(row, results, row.id === pausedRoundId) ?? [],
  );

  if (messages.length > MAX_RENDERED_MESSAGES) {
    return { messages: messages.slice(-MAX_RENDERED_MESSAGES), trimmed: true };
  }
  return { messages, trimmed };
}
