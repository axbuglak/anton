import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  POLICY_DECISIONS,
  POLICY_REASON_CODES,
  POLICY_REASON_DECISION,
  type PolicyDecisionKind,
} from "@anton/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TOOL_EXECUTION_COLUMNS, mapToolExecutionRow } from "../chat/tool-execution-mapper.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { DEFAULT_MIGRATIONS_DIR, loadMigrations } from "./load-migrations.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";
const HASH = "d".repeat(64);
const SQL = readFileSync(join(DEFAULT_MIGRATIONS_DIR, "0007_policy_decisions.sql"), "utf8").replace(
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
});
afterEach(() => {
  db.close();
});

function insert(columns: Record<string, string | null>): void {
  db.prepare(
    `INSERT INTO tool_executions
       (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at,
        policy_decision, policy_reason)
     VALUES ('exec_1', 'run_1', 'k', 'a.b', 'running', :hash, :at, :decision, :reason)`,
  ).run({ hash: HASH, at: T0, decision: null, reason: null, ...columns });
}

describe("migration 0007 policy decisions", () => {
  it("is the seventh migration", () => {
    expect(loadMigrations().map((migration) => migration.version)).toContain(7);
    expect(migrateDatabase(db).applied).toEqual([]);
  });

  it("repeats the domain decision list", () => {
    const decisions = SQL.match(/policy_decision IN \(([^)]*)\)/)?.[1] ?? "";

    expect(quotedList(decisions)).toEqual([...POLICY_DECISIONS]);
  });

  it("repeats each decision's reason codes from the domain table", () => {
    const fromSql = (decision: PolicyDecisionKind): string[] => {
      const pattern = new RegExp(
        `policy_decision = '${decision}' AND policy_reason IN \\(([^)]*)\\)`,
      );
      return quotedList(SQL.match(pattern)?.[1] ?? "");
    };

    for (const decision of POLICY_DECISIONS) {
      const expected = POLICY_REASON_CODES.filter(
        (code) => POLICY_REASON_DECISION[code] === decision,
      );
      expect(fromSql(decision)).toEqual(expected);
    }
  });

  it("keeps an old row valid: both columns are NULL", () => {
    expect(() => {
      insert({});
    }).not.toThrow();
    expect(db.prepare("SELECT policy_decision, policy_reason FROM tool_executions").get()).toEqual({
      policy_decision: null,
      policy_reason: null,
    });
  });

  it.each(POLICY_REASON_CODES)("accepts the reason code %s with its own decision", (reason) => {
    expect(() => {
      insert({ decision: POLICY_REASON_DECISION[reason], reason });
    }).not.toThrow();
  });

  it.each(
    POLICY_REASON_CODES.flatMap((reason) =>
      POLICY_DECISIONS.filter((decision) => decision !== POLICY_REASON_DECISION[reason]).map(
        (decision) => ({ reason, decision }),
      ),
    ),
  )("refuses $reason paired with $decision", ({ reason, decision }) => {
    expect(() => {
      insert({ decision, reason });
    }).toThrow(/CHECK constraint failed/);
  });

  it.each([
    ["a reason without a decision", { decision: null, reason: "low_risk_allowed" }],
    ["a decision without a reason", { decision: "allow", reason: null }],
    ["allow with a deny reason", { decision: "allow", reason: "high_risk_blocked" }],
    ["an unknown decision", { decision: "maybe", reason: "low_risk_allowed" }],
    ["an unknown reason", { decision: "allow", reason: "because" }],
    ["a reason that quotes an argument", { decision: "deny", reason: "folder Secret/Notes" }],
  ])("refuses %s", (_name, columns) => {
    expect(() => {
      insert(columns);
    }).toThrow(/CHECK constraint failed/);
  });
});

describe("upgrading from 0006 with rows already stored", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function databaseAtVersion6(): SqliteDatabase {
    const dir = mkdtempSync(join(tmpdir(), "anton-migrations-"));
    dirs.push(dir);
    for (const migration of loadMigrations().filter((entry) => entry.version <= 6)) {
      const file = `${String(migration.version).padStart(4, "0")}_${migration.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, file), join(dir, file));
    }
    const old = openDatabase({ path: ":memory:" });
    migrateDatabase(old, { migrationsDir: dir });
    return old;
  }

  it("keeps old rows readable, leaves their policy empty and still accepts new ones", () => {
    const old = databaseAtVersion6();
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
    const insertOld = old.prepare(
      `INSERT INTO tool_executions
         (id, run_id, idempotency_key, tool_id, status, rejection_reason, arguments_hash,
          result_chars, started_at, completed_at)
       VALUES (:id, 'run_1', :key, 'a.b', :status, :reason, :hash, :chars, :at, :done)`,
    );
    insertOld.run({
      id: "exec_1",
      key: "k1",
      status: "running",
      reason: null,
      hash: HASH,
      chars: null,
      at: T0,
      done: null,
    });
    insertOld.run({
      id: "exec_2",
      key: "k2",
      status: "rejected",
      reason: "policy_denied",
      hash: HASH,
      chars: null,
      at: T0,
      done: T0,
    });
    insertOld.run({
      id: "exec_3",
      key: "k3",
      status: "succeeded",
      reason: null,
      hash: HASH,
      chars: 5,
      at: T0,
      done: T0,
    });

    const result = migrateDatabase(old);

    expect(result.applied.map((entry) => entry.version)).toEqual([
      7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
    ]);
    const rows = old
      .prepare(`SELECT ${TOOL_EXECUTION_COLUMNS} FROM tool_executions ORDER BY id`)
      .all()
      .map(mapToolExecutionRow);
    expect(rows.map((row) => [row.id, row.status, row.policy])).toEqual([
      ["exec_1", "running", null],
      ["exec_2", "rejected", null],
      ["exec_3", "succeeded", null],
    ]);
    // Startup recovery still works on an old running row, and a new row can carry a policy.
    expect(
      old
        .prepare(
          "UPDATE tool_executions SET status = 'interrupted', completed_at = ? WHERE status = 'running'",
        )
        .run(T0).changes,
    ).toBe(1);
    old
      .prepare(
        `INSERT INTO tool_executions
           (id, run_id, idempotency_key, tool_id, status, rejection_reason, arguments_hash,
            started_at, completed_at, policy_decision, policy_reason)
         VALUES ('exec_4', 'run_1', 'k4', 'a.b', 'rejected', 'policy_denied', ?, ?, ?, 'require_approval',
                 'medium_risk_needs_approval')`,
      )
      .run(HASH, T0, T0);
    old.close();
  });
});
