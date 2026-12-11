import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RETRIEVAL_SOURCE_TYPES } from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR, loadMigrations } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";
const SQL = readFileSync(join(DEFAULT_MIGRATIONS_DIR, "0006_retrieval.sql"), "utf8").replace(
  /--.*$/gm,
  "",
);
const HASH = "e".repeat(64);

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  db.prepare(
    "INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv_1', 't', ?, ?)",
  ).run(T0, T0);
  db.prepare(
    `INSERT INTO runs (id, conversation_id, status, provider_id, started_at, updated_at)
     VALUES ('run_1', 'conv_1', 'received', 'fake', ?, ?)`,
  ).run(T0, T0);
});
afterEach(() => {
  db.close();
});

function insertSource(overrides: Record<string, string | number | null> = {}): void {
  db.prepare(
    `INSERT INTO run_sources (run_id, ordinal, source_type, source_ref, chunk_id, content_hash)
     VALUES (:run_id, :ordinal, :source_type, :source_ref, :chunk_id, :content_hash)`,
  ).run({
    run_id: "run_1",
    ordinal: 1,
    source_type: "note",
    source_ref: "A.md",
    chunk_id: "chk_1",
    content_hash: HASH,
    ...overrides,
  });
}

describe("migration 0006 retrieval", () => {
  it("keeps version 6 in the list and is a no-op the second time", () => {
    expect(loadMigrations().map((migration) => migration.version)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
    expect(migrateDatabase(db).applied).toEqual([]);
  });

  it("repeats the domain list of source types", () => {
    const match = /source_type IN \(([^()]*)\)/.exec(SQL);
    const listed = (match?.[1] ?? "").split(",").map((item) => item.trim().replace(/^'|'$/g, ""));
    expect(listed).toEqual([...RETRIEVAL_SOURCE_TYPES]);
  });

  it("adds a nullable retrieval switch: existing rows are NULL, 0 and 1 are the only values", () => {
    expect(db.prepare("SELECT retrieval_enabled AS v FROM conversations").get()?.["v"]).toBeNull();
    db.prepare("UPDATE conversations SET retrieval_enabled = 0").run();
    db.prepare("UPDATE conversations SET retrieval_enabled = 1").run();
    expect(() => db.prepare("UPDATE conversations SET retrieval_enabled = 2").run()).toThrow(
      /CHECK constraint failed/,
    );
  });

  it("keeps a database that already held conversations", () => {
    const old = openDatabase({ path: ":memory:" });
    const upToFive = mkdtempSync(join(tmpdir(), "anton-migrations-"));
    for (const migration of loadMigrations().filter((entry) => entry.version <= 5)) {
      copyFileSync(
        join(
          DEFAULT_MIGRATIONS_DIR,
          `${String(migration.version).padStart(4, "0")}_${migration.name}.sql`,
        ),
        join(upToFive, `${String(migration.version).padStart(4, "0")}_${migration.name}.sql`),
      );
    }
    migrateDatabase(old, { migrationsDir: upToFive });
    old
      .prepare(
        "INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv_9', 'old', ?, ?)",
      )
      .run(T0, T0);

    migrateDatabase(old);

    expect(old.prepare("SELECT title, retrieval_enabled AS v FROM conversations").get()).toEqual({
      title: "old",
      v: null,
    });
    old.close();
    rmSync(upToFive, { recursive: true, force: true });
  });

  it("stores a note source with chunk and hash, and a memory source with neither", () => {
    insertSource();
    insertSource({
      ordinal: 2,
      source_type: "memory",
      source_ref: "mem_1",
      chunk_id: null,
      content_hash: null,
    });
    expect(db.prepare("SELECT count(*) AS n FROM run_sources").get()?.["n"]).toBe(2);
  });

  it.each([
    ["a note without a chunk", { chunk_id: null }],
    ["a note without a hash", { content_hash: null }],
    ["a short hash", { content_hash: "abc" }],
    ["a bad chunk id", { chunk_id: "x_1" }],
    ["a memory with a chunk", { source_type: "memory" }],
    ["an unknown type", { source_type: "web" }],
    ["an empty reference", { source_ref: "" }],
    ["ordinal 0", { ordinal: 0 }],
  ])("refuses %s", (_name, overrides) => {
    expect(() => {
      insertSource(overrides);
    }).toThrow(/CHECK constraint failed/);
  });

  it("refuses a second row with the same run and ordinal, and an unknown run", () => {
    insertSource();
    expect(() => {
      insertSource();
    }).toThrow(/UNIQUE|PRIMARY/);
    expect(() => {
      insertSource({ run_id: "run_none", ordinal: 5 });
    }).toThrow(/FOREIGN KEY/);
  });

  it("has no column that could hold note text", () => {
    const columns = db
      .prepare("PRAGMA table_info(run_sources)")
      .all()
      .map((row) => row["name"]);
    expect(columns).toEqual([
      "run_id",
      "ordinal",
      "source_type",
      "source_ref",
      "chunk_id",
      "content_hash",
    ]);
  });
});
