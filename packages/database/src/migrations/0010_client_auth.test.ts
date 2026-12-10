import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";

describe("migration 0010 (client auth)", () => {
  it("keeps audit rows, their seq and the append-only triggers, and accepts the new types", () => {
    const db = openDatabase({ path: ":memory:" });
    // Apply only 0001 to 0009 (a copy of the folder), add rows, then apply the real folder.
    const older = mkdtempSync(join(tmpdir(), "anton-mig-"));
    for (const name of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
      if (name < "0010") copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(older, name));
    }
    migrateDatabase(db, { migrationsDir: older });
    rmSync(older, { recursive: true, force: true });
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_a', '${T0}', 'user', 'run.started', 'run', 'run_1', '{"conversationId":"conv_1"}'),
              ('aud_b', '${T0}', 'system', 'run.started', 'run', 'run_2', '{}')`,
    );
    migrateDatabase(db);

    const rows = db.prepare("SELECT seq, id FROM audit_events ORDER BY seq").all();
    expect(rows.map((row) => `${String(row["seq"])}:${String(row["id"])}`)).toEqual([
      "1:aud_a",
      "2:aud_b",
    ]);
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_c', '${T0}', 'user', 'auth.paired', 'session', 'ses_1', '{"kind":"web"}')`,
    );
    expect(db.prepare("SELECT seq FROM audit_events WHERE id = 'aud_c'").get()?.["seq"]).toBe(3);
    expect(() => {
      db.exec("UPDATE audit_events SET actor = 'user'");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec("DELETE FROM audit_events");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec(
        `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
         VALUES ('aud_d', '${T0}', 'user', 'made.up', 'session', 'ses_1', '{}')`,
      );
    }).toThrow();
  });

  it("does not reuse the seq of a pruned top row, and refuses a REPLACE with a free seq", () => {
    const db = openDatabase({ path: ":memory:" });
    const older = mkdtempSync(join(tmpdir(), "anton-mig-"));
    for (const name of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
      if (name < "0010") copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(older, name));
    }
    migrateDatabase(db, { migrationsDir: older });
    rmSync(older, { recursive: true, force: true });
    const insert = (id: string): string =>
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('${id}', '2020-01-01T00:00:00.000Z', 'user', 'run.started', 'run', 'run_1', '{}')`;
    db.exec(insert("aud_a"));
    db.exec(insert("aud_b"));
    db.exec(`UPDATE audit_retention_gate SET cutoff = '2020-06-01T00:00:00.000Z'`);
    db.exec("DELETE FROM audit_events WHERE seq = 2");
    db.exec("UPDATE audit_retention_gate SET cutoff = NULL");
    migrateDatabase(db);
    db.exec(insert("aud_c"));
    expect(db.prepare("SELECT seq FROM audit_events WHERE id = 'aud_c'").get()?.["seq"]).toBe(3);
    expect(() => {
      db.exec(
        `INSERT OR REPLACE INTO audit_events (seq, id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
         VALUES (2, 'aud_x', '2020-01-01T00:00:00.000Z', 'user', 'run.started', 'run', 'run_1', '{}')`,
      );
    }).toThrow(/append-only/);
    expect(() => {
      db.exec(
        `INSERT OR REPLACE INTO audit_events (seq, id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
         VALUES (1, 'aud_y', '2020-01-01T00:00:00.000Z', 'user', 'run.started', 'run', 'run_1', '{}')`,
      );
    }).toThrow(/append-only/);
  });

  it("the auth tables reject bad rows", () => {
    const db = openDatabase({ path: ":memory:" });
    migrateDatabase(db);
    const hash = "a".repeat(64);
    const session = (over: Record<string, string>): string => {
      const v = {
        id: "ses_1",
        hash,
        kind: "web",
        created: T0,
        seen: T0,
        expires: "2026-04-04T05:06:07.089Z",
        revoked: "NULL",
        ...over,
      };
      const revoked = v.revoked === "NULL" ? "NULL" : `'${v.revoked}'`;
      return `INSERT INTO auth_sessions (id, token_hash, kind, label, created_at, last_seen_at, expires_at, revoked_at)
        VALUES ('${v.id}', '${v.hash}', '${v.kind}', 'x', '${v.created}', '${v.seen}', '${v.expires}', ${revoked})`;
    };
    expect(() => {
      db.exec(session({ hash: "A".repeat(64) }));
    }).toThrow();
    expect(() => {
      db.exec(session({ expires: "2026-01-01T00:00:00.000Z" }));
    }).toThrow();
    expect(() => {
      db.exec(session({ revoked: "2026-01-01T00:00:00.000Z" }));
    }).toThrow();
    expect(() => {
      db.exec(session({ kind: "other" }));
    }).toThrow();
    expect(() => {
      db.exec(`INSERT INTO auth_owner (id, created_at) VALUES (2, '${T0}')`);
    }).toThrow();
    expect(() => {
      db.exec(
        `INSERT INTO auth_setup_token (id, token_hash, created_at, expires_at) VALUES (2, '${hash}', '${T0}', '${T0}')`,
      );
    }).toThrow();
    expect(() => {
      db.exec(session({}));
    }).not.toThrow();
  });
});
