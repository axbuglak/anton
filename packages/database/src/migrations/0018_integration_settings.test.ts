import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteChatRepositories } from "../chat/create-sqlite-chat-repositories.js";
import { openDatabase } from "../open-database.js";
import { DEFAULT_MIGRATIONS_DIR } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const OLD = "2020-01-01T00:00:00.000Z";
const T0 = "2026-03-04T05:06:07.089Z";

describe("migration 0018 (integration settings, audit rebuild)", () => {
  it("keeps rows, seq and the counter after a prune, keeps the triggers, accepts the new types", () => {
    const db = openDatabase({ path: ":memory:" });
    const older = mkdtempSync(join(tmpdir(), "anton-mig-"));
    for (const name of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
      if (name < "0018") copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(older, name));
    }
    migrateDatabase(db, { migrationsDir: older });
    rmSync(older, { recursive: true, force: true });
    const insert = (id: string, at: string): void => {
      db.exec(
        `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
         VALUES ('${id}', '${at}', 'user', 'run.started', 'run', 'run_1', '{"conversationId":"conv_1"}')`,
      );
    };
    insert("aud_old", OLD);
    insert("aud_a", T0);
    insert("aud_top", OLD);
    // A prune through the retention gate removes the top row: the counter stays above the highest row.
    db.exec(`UPDATE audit_retention_gate SET cutoff = '2021-01-01T00:00:00.000Z'`);
    db.exec(`DELETE FROM audit_events WHERE id IN ('aud_old', 'aud_top')`);
    db.exec(`UPDATE audit_retention_gate SET cutoff = NULL`);
    const before = db.prepare("SELECT * FROM audit_events ORDER BY seq").all();
    expect(before).toHaveLength(1);
    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_events'").get()).toEqual(
      {
        seq: 3,
      },
    );

    migrateDatabase(db);

    expect(db.prepare("SELECT * FROM audit_events ORDER BY seq").all()).toEqual(before);
    expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_events'").get()).toEqual(
      {
        seq: 3,
      },
    );
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_new', '${T0}', 'user', 'integration.toggled', 'integration', 'intg_0123456789abcdef',
               '{"integrationId":"native","enabled":false}')`,
    );
    // The counter was carried over: the next row is 4, never a reused 2 or 3.
    expect(db.prepare("SELECT seq FROM audit_events WHERE id = 'aud_new'").get()).toEqual({
      seq: 4,
    });
    expect(() => {
      db.exec("UPDATE audit_events SET actor = 'user'");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec("DELETE FROM audit_events");
    }).toThrow(/append-only/);
  });
});

describe("migration 0021 (telegram sender rejections, audit rebuild)", () => {
  it("keeps rows and the counter, keeps the append-only triggers and accepts the new type", () => {
    const db = openDatabase({ path: ":memory:" });
    const older = mkdtempSync(join(tmpdir(), "anton-mig-"));
    for (const name of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
      if (name < "0021") copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(older, name));
    }
    migrateDatabase(db, { migrationsDir: older });
    rmSync(older, { recursive: true, force: true });
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_a', '${T0}', 'user', 'run.started', 'run', 'run_1', '{"conversationId":"conv_1"}')`,
    );
    const before = db.prepare("SELECT * FROM audit_events ORDER BY seq").all();

    migrateDatabase(db);

    expect(db.prepare("SELECT * FROM audit_events ORDER BY seq").all()).toEqual(before);
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_new', '${T0}', 'system', 'integration.sender_rejected', 'integration', 'intg_0123456789abcdef',
               '{"integrationId":"telegram","source":"message","reason":"user_not_allowed"}')`,
    );
    expect(db.prepare("SELECT seq FROM audit_events WHERE id = 'aud_new'").get()).toEqual({
      seq: 2,
    });
    expect(() => {
      db.exec("UPDATE audit_events SET actor = 'user'");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec("DELETE FROM audit_events");
    }).toThrow(/append-only/);
    db.close();
  });
});

describe("migration 0021 (approvals half: decided_channel)", () => {
  const HASH_A = "a".repeat(64);

  function openAt0020() {
    const db = openDatabase({ path: ":memory:" });
    const older = mkdtempSync(join(tmpdir(), "anton-mig-"));
    for (const name of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
      if (name < "0021") copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(older, name));
    }
    migrateDatabase(db, { migrationsDir: older });
    rmSync(older, { recursive: true, force: true });
    db.prepare(
      "INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv_1', 't', ?, ?)",
    ).run(T0, T0);
    db.prepare(
      `INSERT INTO runs (id, conversation_id, status, provider_id, started_at, updated_at)
       VALUES ('run_1', 'conv_1', 'awaiting_approval', 'fake', ?, ?)`,
    ).run(T0, T0);
    db.prepare(
      `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at)
       VALUES ('exec_1', 'run_1', 'k1', 'a.b', 'running', ?, ?)`,
    ).run(HASH_A, T0);
    const insert = (id: string, status: string, hash: string, extra: Record<string, unknown>) => {
      db.prepare(
        `INSERT INTO approvals (id, run_id, tool_execution_id, tool_id, tool_permissions, arguments_hash,
           summary, status, created_at, expires_at, decided_at, decided_by, consumed_at)
         VALUES (?, 'run_1', ?, 'a.b', 'files.write', ?, 's', ?, ?, '2099-01-01T00:00:00.000Z', ?, ?, ?)`,
      ).run(
        id,
        (extra["execution"] as string | null | undefined) ?? null,
        hash,
        status,
        T0,
        (extra["decidedAt"] as string | null | undefined) ?? null,
        (extra["decidedBy"] as string | null | undefined) ?? null,
        (extra["consumedAt"] as string | null | undefined) ?? null,
      );
    };
    insert("apr_pending", "pending", "1".repeat(64), {});
    insert("apr_approved", "approved", "2".repeat(64), { decidedAt: T0, decidedBy: "user" });
    insert("apr_consumed", "consumed", HASH_A, {
      decidedAt: T0,
      decidedBy: "user",
      execution: "exec_1",
      consumedAt: T0,
    });
    db.exec(
      `INSERT INTO audit_events (id, occurred_at, actor, event_type, resource_type, resource_id, metadata)
       VALUES ('aud_old', '${T0}', 'user', 'run.started', 'run', 'run_1', '{"conversationId":"conv_1"}')`,
    );
    return db;
  }

  it("keeps every old approval and audit row, leaves the channel NULL and still reads them", () => {
    const db = openAt0020();
    const approvalsBefore = db.prepare("SELECT * FROM approvals ORDER BY id").all();
    const auditBefore = db.prepare("SELECT * FROM audit_events ORDER BY seq").all();

    migrateDatabase(db);

    const after = db.prepare("SELECT * FROM approvals ORDER BY id").all();
    expect(after).toHaveLength(3);
    for (const [index, row] of after.entries()) {
      expect(row["decided_channel"]).toBeNull();
      const rest: Record<string, unknown> = { ...row };
      delete rest["decided_channel"];
      expect(rest).toEqual(approvalsBefore[index]);
    }
    expect(db.prepare("SELECT * FROM audit_events ORDER BY seq").all()).toEqual(auditBefore);
    const repos = createSqliteChatRepositories(db, {
      clock: { now: () => new Date(T0) },
      ids: { next: (prefix) => `${prefix}_x` },
    });
    for (const id of ["apr_pending", "apr_approved", "apr_consumed"]) {
      expect(repos.approvals.get(id)).toMatchObject({ id, decidedChannel: null });
    }
    expect(repos.approvals.get("apr_consumed")).toMatchObject({ status: "consumed" });
    db.close();
  });

  it("accepts a decision with a channel on an old pending row, refuses a bogus channel and keeps the audit table append-only", () => {
    const db = openAt0020();
    migrateDatabase(db);
    const repos = createSqliteChatRepositories(db, {
      clock: { now: () => new Date(T0) },
      ids: { next: (prefix) => `${prefix}_x` },
    });

    const result = repos.approvals.decide("apr_pending", "approve", "user", "telegram");

    expect(result).toMatchObject({ outcome: "updated" });
    expect(repos.approvals.get("apr_pending")).toMatchObject({
      status: "approved",
      decidedChannel: "telegram",
    });
    expect(() => {
      db.exec("UPDATE approvals SET decided_channel = 'sms' WHERE id = 'apr_approved'");
    }).toThrow(/CHECK|constraint/i);
    // Once set, the channel cannot be rewritten (the trigger of this migration).
    expect(() => {
      db.exec("UPDATE approvals SET decided_channel = 'web' WHERE id = 'apr_pending'");
    }).toThrow(/immutable/);
    // The first write on an old row (NULL to a value) is the decision itself and is allowed.
    db.exec("UPDATE approvals SET decided_channel = 'web' WHERE id = 'apr_approved'");
    expect(() => {
      db.exec("UPDATE audit_events SET actor = 'system'");
    }).toThrow(/append-only/);
    expect(() => {
      db.exec("DELETE FROM audit_events");
    }).toThrow(/append-only/);
    db.close();
  });
});
