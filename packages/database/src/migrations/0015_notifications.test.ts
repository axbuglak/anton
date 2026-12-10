import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NOTIFICATION_KINDS } from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const SQL = readFileSync(join(DEFAULT_MIGRATIONS_DIR, "0015_notifications.sql"), "utf8");
const T0 = "2026-01-01T00:00:00.000Z";
const HASH = "a".repeat(64);

let db: SqliteDatabase;
beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
});
afterEach(() => {
  if (db.isOpen) db.close();
});

function insert(overrides: Record<string, unknown> = {}): void {
  const row = {
    id: "ntf_1",
    kind: "reminder",
    title: "t",
    body: "",
    link: null,
    fingerprint: HASH,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO notifications (id, kind, title, body, link, fingerprint, created_at, updated_at)
     VALUES (@id, @kind, @title, @body, @link, @fingerprint, @created_at, @updated_at)`,
  ).run(row as Record<string, string | null>);
}

describe("migration 0015 notifications", () => {
  it("repeats the domain list of kinds", () => {
    const match = /kind IN \(([^()]*)\)/.exec(SQL);
    const listed = (match?.[1] ?? "").split(",").map((item) => item.trim().replace(/^'|'$/g, ""));
    expect(listed).toEqual([...NOTIFICATION_KINDS]);
  });

  it("accepts a valid row and refuses a bad kind, title, body, link and timestamp", () => {
    insert();
    expect(() => {
      insert({ id: "ntf_2", kind: "spam", fingerprint: "b".repeat(64) });
    }).toThrow();
    expect(() => {
      insert({ id: "ntf_3", title: "", fingerprint: "c".repeat(64) });
    }).toThrow();
    expect(() => {
      insert({ id: "ntf_4", title: "x".repeat(81), fingerprint: "d".repeat(64) });
    }).toThrow();
    expect(() => {
      insert({ id: "ntf_5", body: "x".repeat(201), fingerprint: "e".repeat(64) });
    }).toThrow();
    expect(() => {
      insert({ id: "ntf_6", created_at: "yesterday", fingerprint: "f".repeat(64) });
    }).toThrow();
    expect(() => {
      insert({ id: "bad id", fingerprint: "1".repeat(64) });
    }).toThrow();
  });

  it.each(["https://evil.example", "//evil.example", "approvals", "/a?b=1", "/a b", "/a//b"])(
    "refuses the link %j",
    (link) => {
      expect(() => {
        insert({ link, fingerprint: "2".repeat(64) });
      }).toThrow();
    },
  );

  it("allows one unread row per fingerprint, and a new one after it is read", () => {
    insert();
    expect(() => {
      insert({ id: "ntf_2" });
    }).toThrow();
    db.prepare("UPDATE notifications SET read_at = ? WHERE id = 'ntf_1'").run(T0);
    insert({ id: "ntf_2" });
  });
});
