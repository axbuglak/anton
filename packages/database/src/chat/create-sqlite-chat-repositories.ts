import type { ChatRepositories, ChatRepositoryDeps } from "@anton/domain";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createSqliteApprovalRepository } from "./sqlite-approval-repository.js";
import { createSqliteConversationRepository } from "./sqlite-conversation-repository.js";
import { createSqliteMessageRepository } from "./sqlite-message-repository.js";
import { createSqliteRunRepository } from "./sqlite-run-repository.js";
import { createSqliteToolExecutionRepository } from "./sqlite-tool-execution-repository.js";

/** The one place that builds the SQLite chat repositories. `db` must already be migrated. */
export function createSqliteChatRepositories(
  db: SqliteDatabase,
  deps: ChatRepositoryDeps,
): ChatRepositories {
  const toolExecutions = createSqliteToolExecutionRepository(db, deps);
  return {
    conversations: createSqliteConversationRepository(db, deps),
    messages: createSqliteMessageRepository(db, deps),
    runs: createSqliteRunRepository(db, deps),
    toolExecutions,
    approvals: createSqliteApprovalRepository(db, deps, toolExecutions),
  };
}
