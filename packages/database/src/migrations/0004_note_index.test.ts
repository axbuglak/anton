import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NOTE_INDEX_ERROR_CODES, NOTE_INDEX_STATUSES } from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";
const HASH = "ab".repeat(32);

const SQL = readFileSync(join(DEFAULT_MIGRATIONS_DIR, "0004_note_index.sql"), "utf8").replace(
  /--.*$/gm,
  "",
);

function inList(column: string): string[] {
  const match = new RegExp(`\\b${column}\\s+IN\\s*\\(([^()]*)\\)`).exec(SQL);
  return (match?.[1] ?? "").split(",").map((item) => item.trim().replace(/^'|'$/g, ""));
}

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
});

afterEach(() => {
  db.close();
});

function insertNote(path: string, overrides: Record<string, string | null> = {}): void {
  const row = {
    path,
    content_hash: HASH,
    title: "t",
    mtime: T0,
    status: "indexed",
    error_code: null,
    indexed_at: T0,
    index_version: 1,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO notes (path, content_hash, title, mtime, status, error_code, indexed_at, index_version)
     VALUES (:path, :content_hash, :title, :mtime, :status, :error_code, :indexed_at, :index_version)`,
  ).run(row);
}

describe("migration 0004 and the domain lists", () => {
  it("repeats the domain status and error code lists", () => {
    expect(inList("status")).toEqual([...NOTE_INDEX_STATUSES]);
    expect(inList("error_code")).toEqual([...NOTE_INDEX_ERROR_CODES]);
  });

  it("is applied by a fresh migrate and is a no-op the second time", () => {
    expect(migrateDatabase(db).applied).toEqual([]);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('notes', 'note_chunks', 'note_chunks_fts')",
      )
      .all();
    expect(tables).toHaveLength(3);
  });
});

describe("notes constraints", () => {
  it("accepts an indexed and a failed row", () => {
    insertNote("a.md");
    insertNote("b.md", { content_hash: null, status: "failed", error_code: "too_large" });

    expect(db.prepare("SELECT count(*) AS n FROM notes").get()?.["n"]).toBe(2);
  });

  it.each([
    ["an indexed row without a hash", { content_hash: null }],
    ["a failed row without an error", { status: "failed", content_hash: null }],
    ["a failed row with a hash", { status: "failed", error_code: "too_large" }],
    ["an unknown status", { status: "pending" }],
    ["an unknown error code", { status: "failed", content_hash: null, error_code: "boom" }],
    ["a short hash", { content_hash: "abc" }],
    ["an unparsable time", { mtime: "yesterday" }],
    ["a non-canonical time", { mtime: "2026-03-04 05:06:07" }],
  ])("refuses %s", (_name, overrides) => {
    expect(() => {
      insertNote("x.md", overrides);
    }).toThrow(/CHECK constraint failed/);
  });
});

describe("chunks and the FTS table", () => {
  function insertChunk(id: string, path: string, text: string): void {
    db.prepare(
      `INSERT INTO note_chunks (id, note_path, title, heading_path, start_offset, end_offset, content_hash, text)
       VALUES (?, ?, 't', 'H', 0, 5, ?, ?)`,
    ).run(id, path, HASH, text);
  }

  const find = (word: string): number =>
    Number(
      db
        .prepare("SELECT count(*) AS n FROM note_chunks_fts WHERE note_chunks_fts MATCH ?")
        .get(`"${word}"`)?.["n"],
    );

  it("refuses a chunk of an unknown note (foreign keys are on)", () => {
    expect(() => {
      insertChunk("chk_1", "missing.md", "text");
    }).toThrow(/FOREIGN KEY/);
  });

  it("refuses to delete a note that still has chunks", () => {
    insertNote("a.md");
    insertChunk("chk_1", "a.md", "text");

    expect(() => {
      db.exec("DELETE FROM notes WHERE path = 'a.md'");
    }).toThrow(/FOREIGN KEY/);
  });

  it("keeps the FTS index in step on insert and delete", () => {
    insertNote("a.md");
    insertChunk("chk_1", "a.md", "needle");
    expect(find("needle")).toBe(1);

    db.exec("DELETE FROM note_chunks WHERE id = 'chk_1'");

    expect(find("needle")).toBe(0);
  });

  it("refuses an offset range that ends before it starts", () => {
    insertNote("a.md");

    expect(() =>
      db
        .prepare(
          `INSERT INTO note_chunks (id, note_path, heading_path, start_offset, end_offset, content_hash, text)
           VALUES ('chk_1', 'a.md', '', 9, 3, ?, 'x')`,
        )
        .run(HASH),
    ).toThrow(/CHECK constraint failed/);
  });

  it("serves the per-note lookup from the index", () => {
    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT id FROM note_chunks WHERE note_path = ?")
      .all("a.md")
      .map((row) => String(row["detail"]))
      .join(" ");

    expect(plan).toContain("note_chunks_by_note");
  });
});
