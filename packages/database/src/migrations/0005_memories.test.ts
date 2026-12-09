import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MEMORY_ACTORS,
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_EVENT_KINDS,
  MEMORY_ORIGINS,
  MEMORY_REVIEW_STATUSES,
  MEMORY_SOURCE_TYPES,
} from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";
const SQL = readFileSync(join(DEFAULT_MIGRATIONS_DIR, "0005_memories.sql"), "utf8").replace(
  /--.*$/gm,
  "",
);

function inList(column: string): string[] {
  const match = new RegExp(`\\b${column}\\s+IN\\s*\\(([^()]*)\\)`).exec(SQL);
  return (match?.[1] ?? "").split(",").map((item) => item.trim().replace(/^'|'$/g, ""));
}

let db: SqliteDatabase;
let counter = 0;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  counter = 0;
});
afterEach(() => {
  db.close();
});

function insert(overrides: Record<string, string | null> = {}): void {
  counter += 1;
  const row = {
    id: `mem_${String(counter)}`,
    content: `content number ${String(counter)}`,
    match_key: `content number ${String(counter)}`,
    category: "semantic",
    origin: "direct_user_statement",
    confidence: "high",
    review_status: "confirmed",
    source_type: "message",
    source_ref: "msg_1",
    source_conversation_id: "conv_1",
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO memories (id, content, match_key, category, origin, confidence, review_status,
       source_type, source_ref, source_conversation_id, created_at, updated_at)
     VALUES (:id, :content, :match_key, :category, :origin, :confidence, :review_status,
       :source_type, :source_ref, :source_conversation_id, :created_at, :updated_at)`,
  ).run(row);
}

const integrity = (): void => {
  db.exec("INSERT INTO memories_fts (memories_fts, rank) VALUES ('integrity-check', 1)");
};
const find = (word: string): number =>
  Number(
    db
      .prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?")
      .get(`"${word}"`)?.["n"],
  );

describe("migration 0005 and the domain lists", () => {
  it("repeats the domain lists", () => {
    expect(inList("category")).toEqual([...MEMORY_CATEGORIES]);
    expect(inList("origin")).toEqual([...MEMORY_ORIGINS]);
    expect(inList("confidence")).toEqual([...MEMORY_CONFIDENCES]);
    expect(inList("review_status")).toEqual([...MEMORY_REVIEW_STATUSES]);
    expect(inList("source_type")).toEqual([...MEMORY_SOURCE_TYPES]);
    expect(inList("kind")).toEqual([...MEMORY_EVENT_KINDS]);
    expect(inList("actor")).toEqual([...MEMORY_ACTORS]);
  });

  it("is a no-op the second time", () => {
    expect(migrateDatabase(db).applied).toEqual([]);
  });
});

describe("memories constraints", () => {
  it("accepts a message source and a conversation source", () => {
    insert();
    insert({ source_type: "conversation", source_ref: "conv_1", source_conversation_id: null });
    insert({ source_type: "note", source_ref: "A.md", source_conversation_id: null });
    expect(db.prepare("SELECT count(*) AS n FROM memories").get()?.["n"]).toBe(3);
  });

  it.each([
    ["an unknown category", { category: "other" }],
    ["an unknown origin", { origin: "confirmed" }],
    ["an unknown status", { review_status: "approved" }],
    ["an unknown confidence", { confidence: "certain" }],
    ["too short content", { content: "ab" }],
    ["too long content", { content: "x".repeat(1001) }],
    ["a key over 2000", { match_key: "x".repeat(2001) }],
    ["a message source without a conversation", { source_conversation_id: null }],
    ["a conversation source with a conversation id", { source_type: "conversation" }],
    ["a bad id", { id: "x_1" }],
    ["a non-canonical time", { created_at: "2026-03-04 05:06:07" }],
  ])("refuses %s", (_name, overrides) => {
    expect(() => {
      insert(overrides);
    }).toThrow(/CHECK constraint failed/);
  });

  it("accepts a case-expanded key of 1200 characters", () => {
    insert({ match_key: "i\u0307".repeat(600) });
  });

  it("refuses two live memories with the same key and allows a rejected twin", () => {
    insert({ match_key: "same" });
    expect(() => {
      insert({ match_key: "same", review_status: "pending_review" });
    }).toThrow(/UNIQUE/);
    insert({ match_key: "other", review_status: "rejected" });
    insert({ match_key: "other" });
  });
});

describe("the FTS index holds confirmed memories only", () => {
  it("indexes on insert only when confirmed", () => {
    insert({ content: "needle one", match_key: "k1" });
    insert({ content: "needle two", match_key: "k2", review_status: "pending_review" });
    insert({ content: "needle three", match_key: "k3", review_status: "rejected" });
    expect(find("needle")).toBe(1);
    integrity();
  });

  it("follows every status change, edit and delete (integrity check passes after each)", () => {
    insert({ content: "alpha word", match_key: "k1", review_status: "pending_review" });
    expect(find("alpha")).toBe(0);
    db.exec("UPDATE memories SET review_status = 'confirmed' WHERE id = 'mem_1'");
    expect(find("alpha")).toBe(1);
    integrity();
    db.exec("UPDATE memories SET content = 'beta word', match_key = 'k2' WHERE id = 'mem_1'");
    expect(find("alpha")).toBe(0);
    expect(find("beta")).toBe(1);
    integrity();
    db.exec("UPDATE memories SET review_status = 'rejected' WHERE id = 'mem_1'");
    expect(find("beta")).toBe(0);
    integrity();
    db.exec("UPDATE memories SET review_status = 'confirmed' WHERE id = 'mem_1'");
    db.exec("DELETE FROM memories WHERE id = 'mem_1'");
    expect(find("beta")).toBe(0);
    integrity();
  });

  it("rebuilds to the same content", () => {
    insert({ content: "gamma word", match_key: "k1" });
    insert({ content: "delta word", match_key: "k2", review_status: "pending_review" });
    db.exec("INSERT INTO memories_fts (memories_fts) VALUES ('rebuild')");
    expect(find("gamma")).toBe(1);
    expect(find("delta")).toBe(0);
    integrity();
  });
});

describe("memory_events", () => {
  it("has no foreign key, so the audit survives a deleted memory", () => {
    db.prepare(
      `INSERT INTO memory_events (memory_id, kind, actor, at) VALUES ('mem_gone', 'deleted', 'user', ?)`,
    ).run(T0);
    expect(db.prepare("SELECT count(*) AS n FROM memory_events").get()?.["n"]).toBe(1);
  });

  it("refuses a bad hash length", () => {
    expect(() =>
      db
        .prepare(
          `INSERT INTO memory_events (memory_id, kind, actor, content_hash, at) VALUES ('mem_1', 'created', 'tool', 'abc', ?)`,
        )
        .run(T0),
    ).toThrow(/CHECK constraint failed/);
  });
});
