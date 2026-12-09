import { createInMemoryChatRepositories } from "@anton/domain";
import { afterEach } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { runApprovalRepositoryContract } from "../testing/approval-repository-contract.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

runApprovalRepositoryContract("sqlite", (deps) => {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  return createSqliteChatRepositories(db, deps);
});

runApprovalRepositoryContract("in-memory", createInMemoryChatRepositories);
