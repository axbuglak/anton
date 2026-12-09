import {
  DEFAULT_CONVERSATION_TITLE,
  RepositoryError,
  normalizeTitle,
  resolvePageLimit,
  type ChatRepositoryDeps,
  type Conversation,
  type ConversationPatch,
  type ConversationRepository,
  type NewConversation,
  type Page,
  type PageRequest,
} from "@anton/domain";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";
import { mapConversationRow } from "./conversation-mapper.js";
import { decodeConversationCursor, encodeConversationCursor } from "./cursor.js";

const COLUMNS = "id, title, created_at, updated_at, archived_at, retrieval_enabled";

export function createSqliteConversationRepository(
  db: SqliteDatabase,
  deps: ChatRepositoryDeps,
): ConversationRepository {
  // Prepared once per connection: the schema is migrated before repositories are built.
  const insert = db.prepare(
    "INSERT INTO conversations (id, title, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, NULL)",
  );
  const selectById = db.prepare(`SELECT ${COLUMNS} FROM conversations WHERE id = ?`);
  const selectFirstPage = db.prepare(
    `SELECT ${COLUMNS} FROM conversations WHERE archived_at IS NULL
     ORDER BY updated_at DESC, id DESC LIMIT ?`,
  );
  const selectPageAfter = db.prepare(
    `SELECT ${COLUMNS} FROM conversations WHERE archived_at IS NULL AND (updated_at, id) < (?, ?)
     ORDER BY updated_at DESC, id DESC LIMIT ?`,
  );
  const updateTitle = db.prepare("UPDATE conversations SET title = ? WHERE id = ?");
  // COALESCE keeps the first archive time, which makes archiving idempotent.
  const archive = db.prepare(
    "UPDATE conversations SET archived_at = COALESCE(archived_at, ?) WHERE id = ?",
  );
  const updateRetrieval = db.prepare("UPDATE conversations SET retrieval_enabled = ? WHERE id = ?");
  const unarchive = db.prepare("UPDATE conversations SET archived_at = NULL WHERE id = ?");

  function get(id: string): Conversation | null {
    const row = selectById.get(id);
    return row === undefined ? null : mapConversationRow(row);
  }

  function getExisting(id: string): Conversation {
    const conversation = get(id);
    if (conversation === null) {
      throw new RepositoryError("conversation_not_found", id);
    }
    return conversation;
  }

  function requireChange(changes: number | bigint, id: string): void {
    if (Number(changes) === 0) {
      throw new RepositoryError("conversation_not_found", id);
    }
  }

  // The single place that applies a title and an archive change, so `update` can run both in one
  // transaction while `rename` and `setArchived` stay one statement each.
  function applyArchived(id: string, archived: boolean): void {
    const result = archived ? archive.run(deps.clock.now().toISOString(), id) : unarchive.run(id);
    requireChange(result.changes, id);
  }

  return {
    create(input: NewConversation): Conversation {
      // Not `??`: null is a caller mistake and must fail, only undefined means "default".
      const title = normalizeTitle(
        input.title === undefined ? DEFAULT_CONVERSATION_TITLE : input.title,
      );
      const id = deps.ids.next("conv");
      const now = deps.clock.now().toISOString();
      insert.run(id, title, now, now);
      return getExisting(id);
    },

    get,

    list(request: PageRequest): Page<Conversation> {
      const limit = resolvePageLimit(request.limit);
      const rows =
        request.cursor === undefined
          ? selectFirstPage.all(limit + 1)
          : selectPageAfter.all(...cursorParameters(request.cursor), limit + 1);
      const items = rows.slice(0, limit).map(mapConversationRow);
      const last = items.at(-1);
      const hasMore = rows.length > limit;
      return {
        items,
        nextCursor:
          hasMore && last !== undefined
            ? encodeConversationCursor({ updatedAt: last.updatedAt, id: last.id })
            : null,
      };
    },

    rename(id: string, title: string): Conversation {
      const normalized = normalizeTitle(title);
      requireChange(updateTitle.run(normalized, id).changes, id);
      return getExisting(id);
    },

    setArchived(id: string, archived: boolean): Conversation {
      applyArchived(id, archived);
      return getExisting(id);
    },

    update(id: string, patch: ConversationPatch): Conversation {
      const title = patch.title === undefined ? undefined : normalizeTitle(patch.title);
      return withTransaction(db, () => {
        if (title !== undefined) {
          requireChange(updateTitle.run(title, id).changes, id);
        }
        if (patch.archived !== undefined) {
          applyArchived(id, patch.archived);
        }
        if (patch.retrievalEnabled !== undefined) {
          const stored = patch.retrievalEnabled === null ? null : Number(patch.retrievalEnabled);
          requireChange(updateRetrieval.run(stored, id).changes, id);
        }
        return getExisting(id);
      });
    },
  };
}

function cursorParameters(raw: string): [string, string] {
  const position = decodeConversationCursor(raw);
  return [position.updatedAt, position.id];
}
