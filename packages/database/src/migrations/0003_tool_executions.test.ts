import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { schemaSnapshot } from "../test-helpers.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";
const HASH = "ab".repeat(32);

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  db.exec(
    `INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv_1', 't', '${T0}', '${T0}')`,
  );
  db.exec(
    `INSERT INTO runs (id, conversation_id, status, provider_id, started_at, updated_at)
     VALUES ('run_1', 'conv_1', 'received', 'fake', '${T0}', '${T0}')`,
  );
});

afterEach(() => {
  db.close();
});

type Overrides = Record<string, string | number | null>;

// A coherent running row, which each case then changes.
function insertExecution(overrides: Overrides = {}): void {
  const row = {
    id: "exec_1",
    run_id: "run_1",
    idempotency_key: "run_1:1",
    tool_id: "notes.search",
    status: "running",
    rejection_reason: null,
    failure_code: null,
    arguments_hash: HASH,
    result_chars: null,
    truncated: 0,
    started_at: T0,
    completed_at: null,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, rejection_reason,
       failure_code, arguments_hash, result_chars, truncated, started_at, completed_at)
     VALUES (:id, :run_id, :idempotency_key, :tool_id, :status, :rejection_reason,
       :failure_code, :arguments_hash, :result_chars, :truncated, :started_at, :completed_at)`,
  ).run(row);
}

function count(): number {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM tool_executions").get()?.["n"]);
}

describe("migration 0003 tool_executions", () => {
  it("applies on a fresh database and records version 3", () => {
    const versions = db
      .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
      .all();

    expect(versions).toEqual([
      { version: 1, name: "conversations_and_messages" },
      { version: 2, name: "runs" },
      { version: 3, name: "tool_executions" },
      { version: 4, name: "note_index" },
      { version: 5, name: "memories" },
      { version: 6, name: "retrieval" },
      { version: 7, name: "policy_decisions" },
      { version: 8, name: "approvals" },
      { version: 9, name: "audit_events" },
      { version: 10, name: "client_auth" },
      { version: 11, name: "jobs" },
      { version: 12, name: "event_dedupe" },
      { version: 13, name: "job_retry" },
      { version: 14, name: "schedules" },
      { version: 15, name: "notifications" },
      { version: 16, name: "mcp_pins" },
      { version: 17, name: "push_subscriptions" },
      { version: 18, name: "integration_settings" },
      { version: 19, name: "sync_cursors" },
      { version: 20, name: "audit_job_events" },
      { version: 21, name: "telegram" },
    ]);
    const names = schemaSnapshot(db).map((entry) => (entry as { name: string }).name);
    expect(names).toEqual(
      expect.arrayContaining([
        "tool_executions",
        "tool_executions_by_run",
        "tool_executions_running",
      ]),
    );
  });

  it("is a no-op when run again", () => {
    const before = schemaSnapshot(db);

    const result = migrateDatabase(db);

    expect(result.applied).toEqual([]);
    expect(schemaSnapshot(db)).toEqual(before);
  });

  it("has no conversation or duration column, and none for arguments or results", () => {
    const columns = db
      .prepare("SELECT name FROM pragma_table_info('tool_executions') ORDER BY cid")
      .all()
      .map((row) => String(row["name"]));

    expect(columns).toEqual([
      "id",
      "run_id",
      "idempotency_key",
      "tool_id",
      "status",
      "rejection_reason",
      "failure_code",
      "arguments_hash",
      "result_chars",
      "truncated",
      "started_at",
      "completed_at",
      // Added by 0007: ADD COLUMN appends.
      "policy_decision",
      "policy_reason",
    ]);
  });

  describe("coherent rows", () => {
    it.each<[string, Overrides]>([
      ["running", {}],
      ["succeeded", { status: "succeeded", result_chars: 10, completed_at: T0 }],
      [
        "succeeded and truncated",
        { status: "succeeded", result_chars: 0, truncated: 1, completed_at: T0 },
      ],
      ["failed", { status: "failed", failure_code: "tool_threw", completed_at: T0 }],
      ["timed out", { status: "timed_out", completed_at: T0 }],
      ["cancelled after it started", { status: "cancelled", completed_at: T0 }],
      ["interrupted", { status: "interrupted", completed_at: T0 }],
      [
        "rejected with a hash",
        { status: "rejected", rejection_reason: "policy_denied", completed_at: T0 },
      ],
      [
        "rejected before validation",
        {
          status: "rejected",
          rejection_reason: "invalid_arguments",
          arguments_hash: null,
          completed_at: T0,
        },
      ],
      [
        "rejected as an unknown tool",
        {
          status: "rejected",
          rejection_reason: "unknown_tool",
          tool_id: null,
          arguments_hash: null,
          completed_at: T0,
        },
      ],
    ])("accepts a %s row", (_label, overrides) => {
      insertExecution(overrides);

      expect(count()).toBe(1);
    });

    it("defaults truncated to 0", () => {
      db.exec(
        `INSERT INTO tool_executions (id, run_id, idempotency_key, tool_id, status, arguments_hash, started_at)
         VALUES ('exec_1', 'run_1', 'run_1:1', 'a', 'running', '${HASH}', '${T0}')`,
      );

      expect(db.prepare("SELECT truncated FROM tool_executions").get()).toEqual({ truncated: 0 });
    });
  });

  describe("CHECK constraints", () => {
    it.each<[string, Overrides]>([
      ["an id without the exec prefix", { id: "run_1" }],
      ["an id that is only the prefix", { id: "exec_" }],
      ["an empty idempotency key", { idempotency_key: "" }],
      ["an idempotency key over 100 characters", { idempotency_key: "k".repeat(101) }],
      ["an empty tool id", { tool_id: "" }],
      ["a tool id over 64 characters", { tool_id: "t".repeat(65) }],
      ["an unknown status", { status: "paused", completed_at: T0 }],
      [
        "an unknown rejection reason",
        { status: "rejected", rejection_reason: "nope", completed_at: T0 },
      ],
      ["an unknown failure code", { status: "failed", failure_code: "boom", completed_at: T0 }],
      ["a short hash", { arguments_hash: "ab".repeat(31) }],
      ["a long hash", { arguments_hash: "ab".repeat(33) }],
      ["an uppercase hash", { arguments_hash: "AB".repeat(32) }],
      ["a hash that is not hex", { arguments_hash: `${"ab".repeat(31)}zz` }],
      ["a hash with a newline", { arguments_hash: `${"ab".repeat(31)}a\n` }],
      ["a negative result size", { status: "succeeded", result_chars: -1, completed_at: T0 }],
      ["a fractional result size", { status: "succeeded", result_chars: 1.5, completed_at: T0 }],
      [
        "a result size that is text",
        { status: "succeeded", result_chars: "five", completed_at: T0 },
      ],
      [
        "truncated other than 0 or 1",
        { status: "succeeded", result_chars: 1, truncated: 2, completed_at: T0 },
      ],
      ["started_at shape", { started_at: "yesterday" }],
      ["started_at without milliseconds", { started_at: "2026-03-04T05:06:07Z" }],
      ["completed_at shape", { status: "timed_out", completed_at: "x" }],
    ])("rejects %s", (_label, overrides) => {
      expect(() => {
        insertExecution(overrides);
      }).toThrow(/CHECK constraint failed/);
      expect(count()).toBe(0);
    });
  });

  describe("coherence of status and fields", () => {
    it.each<[string, Overrides]>([
      ["running with completed_at", { completed_at: T0 }],
      ["a finished status without completed_at", { status: "timed_out" }],
      ["succeeded without completed_at", { status: "succeeded", result_chars: 1 }],
      ["interrupted without completed_at", { status: "interrupted" }],
      ["rejected without a reason", { status: "rejected", completed_at: T0 }],
      [
        "a reason on a status other than rejected",
        { status: "cancelled", rejection_reason: "disabled", completed_at: T0 },
      ],
      ["a reason on a running row", { rejection_reason: "disabled" }],
      ["failed without a code", { status: "failed", completed_at: T0 }],
      [
        "a code on a status other than failed",
        { status: "timed_out", failure_code: "tool_threw", completed_at: T0 },
      ],
      ["succeeded without a result size", { status: "succeeded", completed_at: T0 }],
      [
        "a result size on a status other than succeeded",
        { status: "failed", failure_code: "tool_threw", result_chars: 1, completed_at: T0 },
      ],
      ["a result size on a running row", { result_chars: 1 }],
      [
        "a result size on an interrupted row",
        { status: "interrupted", result_chars: 1, completed_at: T0 },
      ],
      [
        "truncated on a failed row",
        { status: "failed", failure_code: "tool_threw", truncated: 1, completed_at: T0 },
      ],
      ["truncated on a running row", { truncated: 1 }],
      ["a running row without a hash", { arguments_hash: null }],
      [
        "a succeeded row without a hash",
        { status: "succeeded", result_chars: 1, arguments_hash: null, completed_at: T0 },
      ],
      [
        "a cancelled row without a hash",
        { status: "cancelled", arguments_hash: null, completed_at: T0 },
      ],
      [
        "an interrupted row without a hash",
        { status: "interrupted", arguments_hash: null, completed_at: T0 },
      ],
      ["no tool id without the unknown_tool reason", { tool_id: null, arguments_hash: null }],
      [
        "no tool id on a rejection for another reason",
        {
          status: "rejected",
          rejection_reason: "disabled",
          tool_id: null,
          arguments_hash: null,
          completed_at: T0,
        },
      ],
      [
        "a hash without a tool id",
        { status: "rejected", rejection_reason: "unknown_tool", tool_id: null, completed_at: T0 },
      ],
    ])("rejects %s", (_label, overrides) => {
      expect(() => {
        insertExecution(overrides);
      }).toThrow(/CHECK constraint failed/);
      expect(count()).toBe(0);
    });

    it("rejects an update that breaks the coherence of a stored row", () => {
      insertExecution();

      expect(() => {
        db.exec("UPDATE tool_executions SET status = 'succeeded' WHERE id = 'exec_1'");
      }).toThrow(/CHECK constraint failed/);
    });
  });

  describe("keys", () => {
    it("enforces the run foreign key", () => {
      expect(() => {
        insertExecution({ run_id: "run_missing" });
      }).toThrow(/FOREIGN KEY/);
    });

    it("refuses to delete a run that has tool executions", () => {
      insertExecution();

      expect(() => {
        db.exec("DELETE FROM runs WHERE id = 'run_1'");
      }).toThrow(/FOREIGN KEY/);
    });

    it("rejects a repeated idempotency key, even for another run", () => {
      insertExecution();
      db.exec(
        `INSERT INTO runs (id, conversation_id, status, provider_id, started_at, updated_at, completed_at)
         VALUES ('run_2', 'conv_1', 'cancelled', 'fake', '${T0}', '${T0}', '${T0}')`,
      );

      expect(() => {
        insertExecution({ id: "exec_2" });
      }).toThrow(/UNIQUE/);
      expect(() => {
        insertExecution({ id: "exec_3", run_id: "run_2" });
      }).toThrow(/UNIQUE/);
    });

    it("rejects a repeated id", () => {
      insertExecution();

      expect(() => {
        insertExecution({ idempotency_key: "run_1:2" });
      }).toThrow(/UNIQUE|PRIMARY/);
    });
  });
});
