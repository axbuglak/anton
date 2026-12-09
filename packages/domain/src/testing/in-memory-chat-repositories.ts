import type { Conversation, NewConversation } from "../conversation.js";
import type { JsonObject } from "../json.js";
import type { Message } from "../messages.js";
import { DEFAULT_CONVERSATION_TITLE, normalizeTitle } from "../conversation.js";
import type { Page, PageRequest } from "../pagination.js";
import { resolvePageLimit } from "../pagination.js";
import type { ChatRepositories, ChatRepositoryDeps } from "../repositories.js";
import { RepositoryError } from "../repository-errors.js";
import { isTerminalRunStatus } from "../run.js";
import { createInMemoryApprovalRepository } from "./in-memory-approval-repository.js";
import { createInMemoryRunRepository } from "./in-memory-run-repository.js";
import { createInMemoryToolExecutionRepository } from "./in-memory-tool-execution-repository.js";
import type {
  NewMessage,
  StatusChange,
  StatusTransitionResult,
  StoredMessage,
} from "../stored-message.js";
import {
  assertAllowedTransition,
  assertMessageStatus,
  assertRoleUnchanged,
  serializeBounded,
} from "../stored-message.js";

const FIRST_SEQUENCE = 1;
const MAX_CURSOR_LENGTH = 512;
const MAX_CURSOR_ID_LENGTH = 128;
const CONVERSATION_ID_PREFIX = "conv_";

// Everything stored is plain JSON data. `structuredClone` is not in the domain's
// lib set (no Node or DOM types), so a JSON round trip makes the copies.
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// Cursors are opaque by convention only. The domain has no Node or DOM types,
// so there is no base64 helper: URI encoding keeps the text safe to pass around.
// They are not interchangeable with the SQLite repositories' cursors.
function encodeCursor(payload: object): string {
  return encodeURIComponent(JSON.stringify(payload));
}

function decodeCursor(cursor: string): unknown {
  if (cursor.length > MAX_CURSOR_LENGTH) {
    throw new RepositoryError("invalid_cursor");
  }
  try {
    return JSON.parse(decodeURIComponent(cursor));
  } catch {
    throw new RepositoryError("invalid_cursor");
  }
}

interface ConversationCursor {
  readonly updatedAt: string;
  readonly id: string;
}

function isIsoTimestamp(value: string): boolean {
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

// Hand-written checks that mirror the SQLite cursor schema, so a well-formed
// but meaningless cursor is `invalid_cursor` here as well.
function decodeConversationCursor(cursor: string): ConversationCursor {
  const decoded = decodeCursor(cursor) as Partial<ConversationCursor> | null;
  const updatedAt = decoded?.updatedAt;
  const id = decoded?.id;
  if (
    typeof updatedAt !== "string" ||
    !isIsoTimestamp(updatedAt) ||
    typeof id !== "string" ||
    !id.startsWith(CONVERSATION_ID_PREFIX) ||
    id.length === CONVERSATION_ID_PREFIX.length ||
    id.length > MAX_CURSOR_ID_LENGTH
  ) {
    throw new RepositoryError("invalid_cursor");
  }
  return { updatedAt, id };
}

function decodeSequenceCursor(cursor: string): number {
  const decoded = decodeCursor(cursor) as { sequence?: unknown } | null;
  const sequence = decoded?.sequence;
  if (!Number.isSafeInteger(sequence) || (sequence as number) < FIRST_SEQUENCE) {
    throw new RepositoryError("invalid_cursor");
  }
  return sequence as number;
}

// `ordered` already starts after the cursor. Reading `limit + 1` items is how
// a page learns whether another one follows.
function toPage<T>(ordered: readonly T[], limit: number, cursorOf: (item: T) => string): Page<T> {
  const items = ordered.slice(0, limit);
  const last = items.at(-1);
  const hasMore = ordered.length > limit && last !== undefined;
  return { items: cloneJson(items), nextCursor: hasMore ? cursorOf(last) : null };
}

function isAfterCursor(conversation: Conversation, cursor: ConversationCursor): boolean {
  if (conversation.updatedAt !== cursor.updatedAt) {
    return conversation.updatedAt < cursor.updatedAt;
  }
  return conversation.id < cursor.id;
}

function newestFirst(first: Conversation, second: Conversation): number {
  if (first.updatedAt !== second.updatedAt) {
    return first.updatedAt < second.updatedAt ? 1 : -1;
  }
  return first.id < second.id ? 1 : -1;
}

/**
 * In-memory test double for the chat repositories, with the same observable
 * semantics as the SQLite ones. Both repositories share one store.
 *
 * Limits: the domain has no schema library, so the fake checks status, size,
 * depth and serializability but not the shape of a message (an extra property
 * or a wrong field type that the compiler would catch). The SQLite repository
 * rejects those as `invalid_message`. Reads cannot hit a corrupt row here, so
 * the SQLite behaviour that one corrupt row fails a whole list page (fail-fast
 * on purpose) has no counterpart.
 */
export function createInMemoryChatRepositories(deps: ChatRepositoryDeps): ChatRepositories {
  const conversations = new Map<string, Conversation>();
  const messages = new Map<string, StoredMessage>();
  const nowIso = (): string => deps.clock.now().toISOString();

  function requireConversation(id: string): Conversation {
    const conversation = conversations.get(id);
    if (conversation === undefined) {
      throw new RepositoryError("conversation_not_found", id);
    }
    return conversation;
  }

  function messagesOf(conversationId: string): StoredMessage[] {
    return [...messages.values()]
      .filter((stored) => stored.conversationId === conversationId)
      .sort((first, second) => first.sequence - second.sequence);
  }

  function saveConversation(updated: Conversation): Conversation {
    conversations.set(updated.id, updated);
    return cloneJson(updated);
  }

  function create(input: NewConversation): Conversation {
    // Not `??`: null is a caller mistake and must fail, only undefined means "default".
    const title = normalizeTitle(
      input.title === undefined ? DEFAULT_CONVERSATION_TITLE : input.title,
    );
    const now = nowIso();
    return saveConversation({
      id: deps.ids.next("conv"),
      title,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      retrievalEnabled: null,
    });
  }

  function list(request: PageRequest): Page<Conversation> {
    const limit = resolvePageLimit(request.limit);
    const cursor =
      request.cursor === undefined ? undefined : decodeConversationCursor(request.cursor);
    const ordered = [...conversations.values()]
      .filter((conversation) => conversation.archivedAt === null)
      .sort(newestFirst)
      .filter((conversation) => cursor === undefined || isAfterCursor(conversation, cursor));
    return toPage(ordered, limit, ({ updatedAt, id }) => encodeCursor({ updatedAt, id }));
  }

  function append(input: NewMessage): StoredMessage {
    assertMessageStatus(input.status);
    const conversation = requireConversation(input.conversationId);
    const messageJson = serializeBounded(input.message, "message");
    const metadataJson = serializeBounded(input.providerMetadata ?? null, "metadata");
    const now = nowIso();
    const lastSequence = messagesOf(conversation.id).at(-1)?.sequence ?? FIRST_SEQUENCE - 1;
    const stored: StoredMessage = {
      id: deps.ids.next("msg"),
      conversationId: conversation.id,
      sequence: lastSequence + 1,
      message: JSON.parse(messageJson) as Message,
      status: input.status,
      providerMetadata: JSON.parse(metadataJson) as JsonObject | null,
      createdAt: now,
    };
    messages.set(stored.id, stored);
    // ISO strings of equal shape compare like the instants they name.
    saveConversation({
      ...conversation,
      updatedAt: now > conversation.updatedAt ? now : conversation.updatedAt,
    });
    return cloneJson(stored);
  }

  function listMessages(conversationId: string, request: PageRequest): Page<StoredMessage> {
    const limit = resolvePageLimit(request.limit);
    const afterSequence = request.cursor === undefined ? 0 : decodeSequenceCursor(request.cursor);
    requireConversation(conversationId);
    const ordered = messagesOf(conversationId).filter(({ sequence }) => sequence > afterSequence);
    return toPage(ordered, limit, ({ sequence }) => encodeCursor({ sequence }));
  }

  function listRecent(conversationId: string, limit: number): readonly StoredMessage[] {
    const validLimit = resolvePageLimit(limit);
    requireConversation(conversationId);
    return cloneJson(messagesOf(conversationId).slice(-validLimit));
  }

  // The check order is part of the contract, and the SQLite repository uses the
  // same one: invalid_status, message_not_found, invalid_status_transition,
  // stale, role_changed, then invalid_message or message_too_large.
  function transitionStatus(
    conversationId: string,
    messageId: string,
    change: StatusChange,
  ): StatusTransitionResult {
    assertMessageStatus(change.expected);
    assertMessageStatus(change.next);
    const stored = messages.get(messageId);
    if (stored === undefined || stored.conversationId !== conversationId) {
      throw new RepositoryError("message_not_found", messageId);
    }
    assertAllowedTransition(change);
    if (stored.status !== change.expected) {
      return { outcome: "stale", actualStatus: stored.status };
    }
    if (change.message !== undefined) {
      assertRoleUnchanged(stored.message.role, change.message, messageId);
    }
    const messageJson =
      change.message === undefined ? undefined : serializeBounded(change.message, "message");
    const metadataJson =
      change.providerMetadata === undefined
        ? undefined
        : serializeBounded(change.providerMetadata, "metadata");
    const updated: StoredMessage = {
      ...stored,
      status: change.next,
      message: messageJson === undefined ? stored.message : (JSON.parse(messageJson) as Message),
      providerMetadata:
        metadataJson === undefined
          ? stored.providerMetadata
          : (JSON.parse(metadataJson) as JsonObject | null),
    };
    messages.set(messageId, updated);
    return { outcome: "updated", message: cloneJson(updated) };
  }

  function failInterruptedStreaming(): number {
    let recovered = 0;
    for (const stored of messages.values()) {
      if (stored.status === "streaming") {
        messages.set(stored.id, { ...stored, status: "failed" });
        recovered += 1;
      }
    }
    return recovered;
  }

  const runs = createInMemoryRunRepository(deps, {
    conversationExists: (id) => conversations.has(id),
    messageRoleInConversation: (messageId, conversationId) => {
      const stored = messages.get(messageId);
      return stored?.conversationId === conversationId ? stored.message.role : null;
    },
  });

  const toolExecutions = createInMemoryToolExecutionRepository(deps, {
    runExists: (runId) => runs.get(runId) !== null,
  });
  return {
    conversations: {
      create,
      get: (id) => cloneJson(conversations.get(id) ?? null),
      list,
      rename: (id, rawTitle) => {
        // Input is validated before the lookup, like the SQLite repository does.
        const title = normalizeTitle(rawTitle);
        return saveConversation({ ...requireConversation(id), title });
      },
      setArchived: (id, archived) => {
        const conversation = requireConversation(id);
        const archivedAt = archived ? (conversation.archivedAt ?? nowIso()) : null;
        return saveConversation({ ...conversation, archivedAt });
      },
      update: (id, patch) => {
        // Validate before the first write, so a rejected patch changes nothing.
        const title = patch.title === undefined ? undefined : normalizeTitle(patch.title);
        const conversation = requireConversation(id);
        const archivedAt =
          patch.archived === undefined
            ? conversation.archivedAt
            : patch.archived
              ? (conversation.archivedAt ?? nowIso())
              : null;
        return saveConversation({
          ...conversation,
          title: title ?? conversation.title,
          archivedAt,
          retrievalEnabled:
            patch.retrievalEnabled === undefined
              ? conversation.retrievalEnabled
              : patch.retrievalEnabled,
        });
      },
    },
    messages: {
      append,
      get: (conversationId, messageId) => {
        const stored = messages.get(messageId);
        return stored?.conversationId === conversationId ? cloneJson(stored) : null;
      },
      list: listMessages,
      listRecent,
      transitionStatus,
      failInterruptedStreaming,
    },
    runs,
    toolExecutions,
    approvals: createInMemoryApprovalRepository(
      deps,
      {
        runExists: (runId) => runs.get(runId) !== null,
        runIsActive: (runId) => {
          const run = runs.get(runId);
          return run !== null && !isTerminalRunStatus(run.status);
        },
      },
      toolExecutions,
    ),
  };
}
