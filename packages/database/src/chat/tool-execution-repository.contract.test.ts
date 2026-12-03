import { createInMemoryChatRepositories } from "@anton/domain";
import { afterEach } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { runToolExecutionRepositoryContract } from "../testing/tool-execution-repository-contract.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

runToolExecutionRepositoryContract("sqlite", (deps) => {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  return createSqliteChatRepositories(db, deps);
});

runToolExecutionRepositoryContract("in-memory", createInMemoryChatRepositories);
