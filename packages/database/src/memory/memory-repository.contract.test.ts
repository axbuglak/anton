import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInMemoryMemoryRepository } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { runMemoryRepositoryContract } from "../testing/memory-repository-contract.js";
import { createSqliteMemoryRepository } from "./sqlite-memory-repository.js";

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) db.close();
});

runMemoryRepositoryContract("sqlite", (deps) => {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  return createSqliteMemoryRepository(db, deps);
});

runMemoryRepositoryContract("in-memory", createInMemoryMemoryRepository);

describe("sqlite memory repository source and plans", () => {
  it("never uses INSERT OR REPLACE or REPLACE INTO (it skips the FTS delete trigger)", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./sqlite-memory-repository.ts", import.meta.url)),
      "utf8",
    );
    expect(source).not.toMatch(/INSERT\s+OR\s+REPLACE/i);
    expect(source).not.toMatch(/REPLACE\s+INTO/i);
  });

  it("looks up a duplicate by index, not by a table scan", () => {
    const db = openDatabase({ path: ":memory:" });
    openDatabases.push(db);
    migrateDatabase(db);
    const plan = (sql: string): string =>
      JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("k"));
    expect(
      plan("SELECT id FROM memories WHERE match_key = ? AND review_status != 'rejected' LIMIT 1"),
    ).toMatch(/USING (COVERING )?INDEX/);
    expect(
      plan("SELECT id FROM memories WHERE match_key = ? AND review_status = 'rejected' LIMIT 1"),
    ).toMatch(/USING (COVERING )?INDEX/);
  });
});
