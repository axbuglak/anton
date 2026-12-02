import { createInMemoryChatRepositories } from "@anton/domain";
import { afterEach } from "vitest";
import { openDatabase } from "../open-database.js";
import { migrateDatabase } from "../migrations/migrate-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { runChatRepositoryContract } from "../testing/chat-repository-contract.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

// Cursor encodings are private to each implementation, so the suite asks for a forger.
runChatRepositoryContract(
  "sqlite",
  (deps) => {
    const db = openDatabase({ path: ":memory:" });
    openDatabases.push(db);
    migrateDatabase(db);
    return createSqliteChatRepositories(db, deps);
  },
  (payload) => Buffer.from(JSON.stringify(payload), "utf8").toString("base64url"),
);

runChatRepositoryContract("in-memory", createInMemoryChatRepositories, (payload) =>
  encodeURIComponent(JSON.stringify(payload)),
);
