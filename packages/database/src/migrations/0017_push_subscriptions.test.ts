import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-01-01T00:00:00.000Z";
const P256DH = "B".repeat(87);
const AUTH = "a".repeat(22);

let db: SqliteDatabase;
beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
});
afterEach(() => {
  if (db.isOpen) db.close();
});

function session(id: string): void {
  db.prepare(
    `INSERT INTO auth_sessions (id, token_hash, kind, label, created_at, last_seen_at, expires_at)
     VALUES (?, ?, 'web', 'x', ?, ?, '2027-01-01T00:00:00.000Z')`,
  ).run(id, randomBytes(32).toString("hex"), T0, T0);
}

function subscribe(overrides: Record<string, string | null> = {}): void {
  const row = {
    id: "psb_1",
    session_id: null,
    endpoint: "https://fcm.googleapis.com/send/a",
    p256dh: P256DH,
    auth: AUTH,
    created_at: T0,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO push_subscriptions (id, session_id, endpoint, p256dh, auth, created_at)
     VALUES (@id, @session_id, @endpoint, @p256dh, @auth, @created_at)`,
  ).run(row);
}

describe("migration 0017 push subscriptions", () => {
  it("accepts a valid row and refuses a bad id, endpoint, key or timestamp", () => {
    subscribe();
    const bad: Record<string, string>[] = [
      { id: "x_1", endpoint: "https://a.example/b" },
      { id: "psb_2", endpoint: "http://fcm.googleapis.com/x" },
      { id: "psb_3", endpoint: `https://a.example/${"x".repeat(1100)}` },
      { id: "psb_4", endpoint: "https://a.example/4", p256dh: "short" },
      { id: "psb_5", endpoint: "https://a.example/5", auth: "bad+chars/bad+chars==" },
      { id: "psb_6", endpoint: "https://a.example/6", created_at: "yesterday" },
    ];
    for (const overrides of bad) {
      expect(() => {
        subscribe(overrides);
      }).toThrow();
    }
  });

  it("the endpoint is unique", () => {
    subscribe();
    expect(() => {
      subscribe({ id: "psb_2" });
    }).toThrow();
  });

  it("deletes a session's subscriptions when the session is revoked, and keeps the others", () => {
    session("ses_a");
    session("ses_b");
    subscribe({ id: "psb_1", session_id: "ses_a", endpoint: "https://a.example/1" });
    subscribe({ id: "psb_2", session_id: "ses_b", endpoint: "https://a.example/2" });
    subscribe({ id: "psb_3", session_id: null, endpoint: "https://a.example/3" });
    db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE id = 'ses_a'").run(T0);
    const left = db.prepare("SELECT id FROM push_subscriptions ORDER BY id").all();
    expect(left).toEqual([{ id: "psb_2" }, { id: "psb_3" }]);
  });

  it("cascades when an ended session row is pruned", () => {
    session("ses_a");
    subscribe({ id: "psb_1", session_id: "ses_a" });
    db.prepare("DELETE FROM auth_sessions WHERE id = 'ses_a'").run();
    expect(db.prepare("SELECT count(*) AS n FROM push_subscriptions").get()).toEqual({ n: 0 });
  });
});
