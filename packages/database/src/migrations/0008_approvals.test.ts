import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPROVAL_ACTORS,
  APPROVAL_STATUSES,
  OPEN_APPROVAL_STATUSES,
  PERMISSIONS,
} from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPROVAL_COLUMNS, mapApprovalRow } from "../chat/approval-mapper.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR, loadMigrations } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";
const T1 = "2026-03-04T05:16:07.089Z";
const HASH = "d".repeat(64);
const SQL = readFileSync(join(DEFAULT_MIGRATIONS_DIR, "0008_approvals.sql"), "utf8").replace(
  /--.*$/gm,
  "",
);

function quotedList(text: string): string[] {
  return [...text.matchAll(/'([a-z_]+)'/g)].map((match) => match[1] ?? "");
}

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
  db.prepare(
    `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at)
     VALUES ('exec_1', 'run_1', 'k1', 'a.b', 'running', ?, ?)`,
  ).run(HASH, T0);
  db.prepare(
    `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at)
     VALUES ('exec_2', 'run_1', 'k2', 'a.b', 'running', ?, ?)`,
  ).run(HASH, T0);
});
afterEach(() => {
  db.close();
});

function insert(columns: Record<string, string | null> = {}): void {
  db.prepare(
    `INSERT INTO approvals
       (id, run_id, tool_execution_id, tool_id, tool_permissions, arguments_hash, summary, status,
        created_at, expires_at, decided_at, decided_by, consumed_at)
     VALUES (:id, 'run_1', :execution, 'a.b', 'files.write', :hash, :summary, :status,
        :created, :expires, :decidedAt, :decidedBy, :consumedAt)`,
  ).run({
    id: "apr_1",
    execution: null,
    hash: HASH,
    summary: "Create note (a.b, medium risk)",
    status: "pending",
    created: T0,
    expires: T1,
    decidedAt: null,
    decidedBy: null,
    consumedAt: null,
    ...columns,
  });
}

const DECIDED = { decidedAt: T0, decidedBy: "user" };
const CONSUMED = { ...DECIDED, execution: "exec_1", consumedAt: T0 };

describe("migration 0008 approvals", () => {
  it("is the eighth migration", () => {
    expect(loadMigrations().map((migration) => migration.version)).toContain(8);
    expect(migrateDatabase(db).applied).toEqual([]);
  });

  it("repeats the domain status list", () => {
    const list = SQL.match(/status IN \(([^)]*)\)\)/)?.[1] ?? "";
    expect(quotedList(list)).toEqual([...APPROVAL_STATUSES]);
  });

  it("repeats the domain actor list", () => {
    const list = SQL.match(/decided_by IN \(([^)]*)\)/)?.[1] ?? "";
    expect(quotedList(list)).toEqual([...APPROVAL_ACTORS]);
  });

  it("repeats the open statuses in every partial index", () => {
    const lists = [...SQL.matchAll(/WHERE status IN \(([^)]*)\)/g)].map((match) =>
      quotedList(match[1] ?? ""),
    );
    expect(lists).toHaveLength(2);
    for (const list of lists) expect(list).toEqual([...OPEN_APPROVAL_STATUSES]);
  });

  it("accepts a coherent row of every status", () => {
    insert({ id: "apr_1", status: "pending" });
    insert({ id: "apr_2", status: "approved", hash: "1".repeat(64), ...DECIDED });
    insert({ id: "apr_3", status: "rejected", hash: "2".repeat(64), ...DECIDED });
    insert({ id: "apr_4", status: "expired", hash: "3".repeat(64) });
    insert({ id: "apr_5", status: "revoked", hash: "4".repeat(64), ...DECIDED });
    insert({ id: "apr_6", status: "consumed", hash: "5".repeat(64), ...CONSUMED });
    const rows = db
      .prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals ORDER BY id`)
      .all()
      .map(mapApprovalRow);
    expect(rows.map((row) => row.status)).toEqual([
      "pending",
      "approved",
      "rejected",
      "expired",
      "revoked",
      "consumed",
    ]);
  });

  it.each([
    ["an unknown status", { status: "maybe" }],
    ["an unknown actor", { status: "approved", decidedAt: T0, decidedBy: "model" }],
    ["a decision with no actor", { status: "approved", decidedAt: T0, decidedBy: null }],
    ["an actor with no decision time", { status: "approved", decidedAt: null, decidedBy: "user" }],
    ["a pending row that is decided", { status: "pending", ...DECIDED }],
    ["an approved row without a decision", { status: "approved" }],
    ["a rejected row without a decision", { status: "rejected" }],
    ["consumed without an execution", { status: "consumed", ...DECIDED, consumedAt: T0 }],
    [
      "consumed without a consumption time",
      { status: "consumed", ...DECIDED, execution: "exec_1" },
    ],
    ["an execution on an approved row", { status: "approved", ...DECIDED, execution: "exec_1" }],
    ["a consumption time on an approved row", { status: "approved", ...DECIDED, consumedAt: T0 }],
    ["expiry not after creation", { expires: T0 }],
    ["an uppercase hash", { hash: "D".repeat(64) }],
    ["a short hash", { hash: "d".repeat(63) }],
    ["an empty summary", { summary: "" }],
    ["a summary over the cap", { summary: "x".repeat(301) }],
    ["a bad id", { id: "approval_1" }],
    ["a timestamp that is not canonical", { created: "2026-03-04 05:06:07" }],
  ])("refuses %s", (_name, columns) => {
    expect(() => {
      insert(columns);
    }).toThrow(/CHECK constraint failed/);
  });

  it("refuses a second open approval for the same call but not after it is final", () => {
    insert({ id: "apr_1" });
    expect(() => {
      insert({ id: "apr_2" });
    }).toThrow(/UNIQUE constraint failed/);
    db.prepare("UPDATE approvals SET status = 'expired' WHERE id = 'apr_1'").run();
    expect(() => {
      insert({ id: "apr_2" });
    }).not.toThrow();
  });

  it("links one execution to at most one approval", () => {
    insert({ id: "apr_1", status: "consumed", ...CONSUMED });
    expect(() => {
      insert({ id: "apr_2", status: "consumed", hash: "1".repeat(64), ...CONSUMED });
    }).toThrow(/UNIQUE constraint failed/);
  });

  it("refuses an approval for a run or execution that does not exist", () => {
    expect(() => {
      db.prepare(
        `INSERT INTO approvals (id, run_id, tool_id, tool_permissions, arguments_hash, summary, status, created_at, expires_at)
         VALUES ('apr_9', 'run_none', 'a.b', '', ?, 's', 'pending', ?, ?)`,
      ).run(HASH, T0, T1);
    }).toThrow(/FOREIGN KEY/);
  });

  it("keeps the permission list within the stored cap for every permission", () => {
    expect([...PERMISSIONS].sort().join(",").length).toBeLessThanOrEqual(300);
  });

  it("has no column that could hold arguments or text beyond the summary", () => {
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('approvals')")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(columns).toEqual([
      "id",
      "run_id",
      "tool_execution_id",
      "tool_id",
      "tool_permissions",
      "arguments_hash",
      "summary",
      "status",
      "created_at",
      "expires_at",
      "decided_at",
      "decided_by",
      "consumed_at",
      // Added by 0021 (P7-07): the closed channel the user decided on, audit only.
      "decided_channel",
    ]);
  });
});

describe("upgrading from 0007 with rows already stored", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("keeps every old row and adds an empty approvals table", () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-migrations-"));
    dirs.push(dir);
    for (const migration of loadMigrations().filter((entry) => entry.version <= 7)) {
      const file = `${String(migration.version).padStart(4, "0")}_${migration.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, file), join(dir, file));
    }
    const old = openDatabase({ path: ":memory:" });
    migrateDatabase(old, { migrationsDir: dir });
    old
      .prepare(
        "INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv_1', 't', ?, ?)",
      )
      .run(T0, T0);
    old
      .prepare(
        `INSERT INTO runs (id, conversation_id, status, provider_id, started_at, updated_at)
         VALUES ('run_1', 'conv_1', 'received', 'fake', ?, ?)`,
      )
      .run(T0, T0);
    old
      .prepare(
        `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at)
         VALUES ('exec_1', 'run_1', 'k1', 'a.b', 'running', ?, ?)`,
      )
      .run(HASH, T0);

    const result = migrateDatabase(old);

    expect(result.applied.map((entry) => entry.version)).toEqual([
      8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
    expect(old.prepare("SELECT id, status FROM tool_executions").all()).toEqual([
      { id: "exec_1", status: "running" },
    ]);
    expect(old.prepare("SELECT count(*) AS n FROM approvals").get()).toEqual({ n: 0 });
    old
      .prepare(
        `INSERT INTO approvals (id, run_id, tool_id, tool_permissions, arguments_hash, summary, status, created_at, expires_at)
         VALUES ('apr_1', 'run_1', 'a.b', '', ?, 's', 'pending', ?, ?)`,
      )
      .run(HASH, T0, T1);
    old.close();
  });
});
