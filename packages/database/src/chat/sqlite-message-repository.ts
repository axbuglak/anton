import {
  MESSAGE_STATUSES,
  RepositoryError,
  assertAllowedTransition,
  assertMessageStatus,
  assertRoleUnchanged,
  resolvePageLimit,
  type ChatRepositoryDeps,
  type MessageRepository,
  type NewMessage,
  type Page,
  type PageRequest,
  type StatusChange,
  type StatusTransitionResult,
  type StoredMessage,
} from "@anton/domain";
import { z } from "zod";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";
import { decodeMessageCursor, encodeMessageCursor } from "./cursor.js";
import { mapMessageRow } from "./message-mapper.js";
import { readColumn } from "./row-columns.js";
import { serializeMessage, serializeMetadata } from "./stored-json.js";

const COLUMNS =
  "id, conversation_id, sequence, role, content_json, provider_metadata_json, status, created_at";

const statusSchema = z.enum(MESSAGE_STATUSES);

// Every operation that writes uses `withTransaction`, which refuses to nest. If a
// caller ever needs these inside its own transaction, that needs a savepoint-based
// design first.
export function createSqliteMessageRepository(
  db: SqliteDatabase,
  deps: ChatRepositoryDeps,
): MessageRepository {
  const conversationExists = db.prepare("SELECT 1 AS present FROM conversations WHERE id = ?");
  // `sequence` is assigned in the INSERT itself, under the write lock taken by
  // withTransaction. UNIQUE (conversation_id, sequence) is the backstop.
  const insert = db.prepare(
    `INSERT INTO messages
       (id, conversation_id, sequence, role, content_json, provider_metadata_json, status, created_at)
     VALUES
       (?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM messages WHERE conversation_id = ?), ?, ?, ?, ?, ?)`,
  );
  // MAX, not a plain assignment: a clock that moved backwards must not lower the
  // list position. ISO strings of one shape compare like the instants they name.
  const touchConversation = db.prepare(
    "UPDATE conversations SET updated_at = MAX(updated_at, ?) WHERE id = ?",
  );
  const selectById = db.prepare(`SELECT ${COLUMNS} FROM messages WHERE id = ?`);
  const selectPage = db.prepare(
    `SELECT ${COLUMNS} FROM messages WHERE conversation_id = ? AND sequence > ?
     ORDER BY sequence ASC LIMIT ?`,
  );
  const selectRecent = db.prepare(
    `SELECT ${COLUMNS} FROM messages WHERE conversation_id = ? ORDER BY sequence DESC LIMIT ?`,
  );
  const updateIfStatus = db.prepare(
    `UPDATE messages SET status = ?, content_json = ?, provider_metadata_json = ?
     WHERE id = ? AND status = ?`,
  );

  const failStreaming = db.prepare(
    "UPDATE messages SET status = 'failed' WHERE status = 'streaming'",
  );

  function assertConversationExists(conversationId: string): void {
    if (conversationExists.get(conversationId) === undefined) {
      throw new RepositoryError("conversation_not_found", conversationId);
    }
  }

  function readStored(id: string): StoredMessage {
    const row = selectById.get(id);
    if (row === undefined) {
      throw new RepositoryError("message_not_found", id);
    }
    return mapMessageRow(row);
  }

  // Check order, shared with the in-memory fake: invalid_status,
  // conversation_not_found, then invalid_message or message_too_large.
  function append(input: NewMessage): StoredMessage {
    assertMessageStatus(input.status);
    return withTransaction(db, () => {
      assertConversationExists(input.conversationId);
      const contentJson = serializeMessage(input.message);
      const metadataJson = serializeMetadata(input.providerMetadata ?? null);
      const id = deps.ids.next("msg");
      const now = deps.clock.now().toISOString();
      insert.run(
        id,
        input.conversationId,
        input.conversationId,
        input.message.role,
        contentJson,
        metadataJson,
        input.status,
        now,
      );
      touchConversation.run(now, input.conversationId);
      return readStored(id);
    });
  }

  function get(conversationId: string, messageId: string): StoredMessage | null {
    const row = selectById.get(messageId);
    if (row === undefined || row["conversation_id"] !== conversationId) return null;
    return mapMessageRow(row);
  }

  function list(conversationId: string, request: PageRequest): Page<StoredMessage> {
    const limit = resolvePageLimit(request.limit);
    const afterSequence = request.cursor === undefined ? 0 : decodeMessageCursor(request.cursor);
    assertConversationExists(conversationId);
    const rows = selectPage.all(conversationId, afterSequence, limit + 1);
    const items = rows.slice(0, limit).map(mapMessageRow);
    const last = items.at(-1);
    const hasMore = rows.length > limit;
    return {
      items,
      nextCursor: hasMore && last !== undefined ? encodeMessageCursor(last.sequence) : null,
    };
  }

  function listRecent(conversationId: string, limit: number): readonly StoredMessage[] {
    const validLimit = resolvePageLimit(limit);
    assertConversationExists(conversationId);
    return selectRecent.all(conversationId, validLimit).map(mapMessageRow).reverse();
  }

  // Check order, shared with the in-memory fake: invalid_status,
  // message_not_found, invalid_status_transition, stale, role_changed, then
  // invalid_message or message_too_large. A message of another conversation is
  // `message_not_found`, the same as an unknown id.
  function transitionStatus(
    conversationId: string,
    messageId: string,
    change: StatusChange,
  ): StatusTransitionResult {
    assertMessageStatus(change.expected);
    assertMessageStatus(change.next);
    return withTransaction(db, () => {
      const row = selectById.get(messageId);
      if (row === undefined || row["conversation_id"] !== conversationId) {
        throw new RepositoryError("message_not_found", messageId);
      }
      assertAllowedTransition(change);
      const actualStatus = readColumn(row, "status", statusSchema);
      if (actualStatus !== change.expected) {
        return { outcome: "stale", actualStatus };
      }
      if (change.message !== undefined) {
        assertRoleUnchanged(readColumn(row, "role", z.string()), change.message, messageId);
      }
      const content =
        change.message === undefined
          ? readColumn(row, "content_json", z.string())
          : serializeMessage(change.message);
      const metadata =
        change.providerMetadata === undefined
          ? readColumn(row, "provider_metadata_json", z.string().nullable())
          : serializeMetadata(change.providerMetadata);
      // The IMMEDIATE transaction holds the write lock since the read above, so the
      // `AND status = ?` guard cannot lose a race here. It is the contract's compare-and-set made explicit.
      updateIfStatus.run(change.next, content, metadata, messageId, change.expected);
      return { outcome: "updated", message: readStored(messageId) };
    });
  }

  // One statement is atomic on its own, so no `withTransaction`. `updated_at` stays
  // untouched on purpose: recovery is housekeeping, not message activity.
  function failInterruptedStreaming(): number {
    return Number(failStreaming.run().changes);
  }

  return { append, get, list, listRecent, transitionStatus, failInterruptedStreaming };
}
