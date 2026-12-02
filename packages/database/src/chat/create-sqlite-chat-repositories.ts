import type { ChatRepositories, ChatRepositoryDeps } from "@anton/domain";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createSqliteConversationRepository } from "./sqlite-conversation-repository.js";
import { createSqliteMessageRepository } from "./sqlite-message-repository.js";

/** The one place that builds both SQLite chat repositories. `db` must already be migrated. */
export function createSqliteChatRepositories(
  db: SqliteDatabase,
  deps: ChatRepositoryDeps,
): ChatRepositories {
  return {
    conversations: createSqliteConversationRepository(db, deps),
    messages: createSqliteMessageRepository(db, deps),
  };
}
