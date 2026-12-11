import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { schemaSnapshot } from "../test-helpers.js";
import { migrateDatabase } from "./migrate-database.js";

const T0 = "2026-03-04T05:06:07.089Z";

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  db.exec(
    `INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv_1', 't', '${T0}', '${T0}')`,
  );
});

afterEach(() => {
  db.close();
});

type Overrides = Record<string, string | number | null>;

function insertRun(overrides: Overrides = {}): void {
  const row = {
    id: "run_1",
    conversation_id: "conv_1",
    status: "received",
    provider_id: "fake",
    model_id: null,
    user_message_id: null,
    assistant_message_id: null,
    started_at: T0,
    updated_at: T0,
    completed_at: null,
    error_code: null,
    error_retryable: null,
    finish_reason: null,
    input_tokens: null,
    output_tokens: null,
    cost_usd: null,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO runs (id, conversation_id, status, provider_id, model_id, user_message_id, assistant_message_id,
       started_at, updated_at, completed_at, error_code, error_retryable, finish_reason, input_tokens, output_tokens, cost_usd)
     VALUES (:id, :conversation_id, :status, :provider_id, :model_id, :user_message_id, :assistant_message_id,
       :started_at, :updated_at, :completed_at, :error_code, :error_retryable, :finish_reason, :input_tokens, :output_tokens, :cost_usd)`,
  ).run(row);
}

function insertTransition(overrides: Overrides = {}): void {
  const row = {
    run_id: "run_1",
    sequence: 1,
    from_status: null,
    to_status: "received",
    at: T0,
    reason: "accepted",
    ...overrides,
  };
  db.prepare(
    `INSERT INTO run_transitions (run_id, sequence, from_status, to_status, at, reason)
     VALUES (:run_id, :sequence, :from_status, :to_status, :at, :reason)`,
  ).run(row);
}

describe("migration 0002 runs", () => {
  it("applies on a fresh database after 0001 and records version 2", () => {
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
        "runs",
        "run_transitions",
        "runs_one_active_per_conversation",
        "runs_by_conversation",
      ]),
    );
  });

  it("is a no-op when run again", () => {
    const before = schemaSnapshot(db);

    const result = migrateDatabase(db);

    expect(result.applied).toEqual([]);
    expect(schemaSnapshot(db)).toEqual(before);
  });

  it("accepts a fresh run and a completed run with usage", () => {
    insertRun();
    insertRun({
      id: "run_2",
      conversation_id: "conv_1",
      status: "completed",
      completed_at: T0,
      finish_reason: "stop",
      input_tokens: 1,
      output_tokens: 2,
      cost_usd: 0.5,
    });
    insertRun({
      id: "run_3",
      status: "failed",
      completed_at: T0,
      error_code: "timeout",
      error_retryable: 1,
    });

    expect(db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 3 });
  });

  it.each(["failed", "cancelled", "interrupted"])("accepts usage on a %s run", (status) => {
    insertRun({
      status,
      completed_at: T0,
      input_tokens: 3,
      output_tokens: 4,
      cost_usd: 0.1,
      ...(status === "failed" ? { error_code: "timeout", error_retryable: 1 } : {}),
    });

    expect(db.prepare("SELECT input_tokens AS n FROM runs").get()).toEqual({ n: 3 });
  });

  it.each([
    ["an unknown status", { status: "paused" }],
    ["an id without the run prefix", { id: "msg_1" }],
    ["started_at shape", { started_at: "yesterday" }],
    ["updated_at without milliseconds", { updated_at: "2026-03-04T05:06:07Z" }],
    ["completed_at shape", { status: "cancelled", completed_at: "x" }],
    ["a terminal status without completed_at", { status: "cancelled" }],
    ["a transient status with completed_at", { completed_at: T0 }],
    [
      "an unknown error code",
      { status: "failed", completed_at: T0, error_code: "boom", error_retryable: 0 },
    ],
    [
      "an error code without retryable",
      { status: "failed", completed_at: T0, error_code: "internal" },
    ],
    ["retryable without an error code", { status: "failed", completed_at: T0, error_retryable: 1 }],
    [
      "an error on a run that did not fail",
      { status: "cancelled", completed_at: T0, error_code: "internal", error_retryable: 0 },
    ],
    [
      "a retryable value other than 0 or 1",
      { status: "failed", completed_at: T0, error_code: "internal", error_retryable: 2 },
    ],
    [
      "an unknown finish reason",
      { status: "completed", completed_at: T0, finish_reason: "tool_calls" },
    ],
    [
      "a finish reason on a run that did not complete",
      { status: "failed", completed_at: T0, finish_reason: "stop" },
    ],
    [
      "input tokens without output tokens",
      { status: "completed", completed_at: T0, input_tokens: 1 },
    ],
    [
      "a negative token count",
      { status: "completed", completed_at: T0, input_tokens: -1, output_tokens: 1 },
    ],
    ["a cost without tokens", { status: "completed", completed_at: T0, cost_usd: 1 }],
    ["usage on a run that is still transient", { input_tokens: 1, output_tokens: 1 }],
    [
      "a negative cost",
      { status: "completed", completed_at: T0, input_tokens: 1, output_tokens: 1, cost_usd: -1 },
    ],
  ])("rejects %s", (_label, overrides) => {
    expect(() => {
      insertRun(overrides);
    }).toThrow(/CHECK constraint failed/);
  });

  it("enforces the conversation foreign key", () => {
    expect(() => {
      insertRun({ conversation_id: "conv_missing" });
    }).toThrow(/FOREIGN KEY/);
  });

  it("enforces the message foreign keys", () => {
    expect(() => {
      insertRun({ user_message_id: "msg_missing" });
    }).toThrow(/FOREIGN KEY/);
    expect(() => {
      insertRun({ assistant_message_id: "msg_missing" });
    }).toThrow(/FOREIGN KEY/);
  });

  it("refuses to delete a conversation that has runs", () => {
    insertRun();

    expect(() => {
      db.exec("DELETE FROM conversations WHERE id = 'conv_1'");
    }).toThrow(/FOREIGN KEY/);
  });

  it("allows one transient run per conversation, in any transient status", () => {
    insertRun();

    expect(() => {
      insertRun({ id: "run_2", status: "tool_running" });
    }).toThrow(/UNIQUE/);
  });

  it("allows many finished runs and a new active one next to them", () => {
    insertRun({ status: "completed", completed_at: T0 });
    insertRun({ id: "run_2", status: "cancelled", completed_at: T0 });
    insertRun({ id: "run_3", status: "interrupted", completed_at: T0 });
    insertRun({ id: "run_4" });

    expect(db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 4 });
  });

  it("frees the active slot when the run reaches a terminal status", () => {
    insertRun();

    db.exec(`UPDATE runs SET status = 'cancelled', completed_at = '${T0}' WHERE id = 'run_1'`);

    expect(() => {
      insertRun({ id: "run_2" });
    }).not.toThrow();
  });
});

describe("migration 0002 run_transitions", () => {
  beforeEach(() => {
    insertRun();
  });

  it("accepts a first row with a null from and a later row with a from", () => {
    insertTransition();
    insertTransition({ sequence: 2, from_status: "received", to_status: "context_building" });

    expect(db.prepare("SELECT COUNT(*) AS n FROM run_transitions").get()).toEqual({ n: 2 });
  });

  it.each([
    ["a first row with a from status", { from_status: "received" }],
    ["a later row without a from status", { sequence: 2 }],
    ["a sequence of 0", { sequence: 0, from_status: "received" }],
    ["an unknown to status", { to_status: "paused" }],
    ["an unknown from status", { sequence: 2, from_status: "paused" }],
    ["an at shape", { at: "yesterday" }],
    ["an empty reason", { reason: "" }],
    ["a reason over 64 characters", { reason: "x".repeat(65) }],
  ])("rejects %s", (_label, overrides) => {
    expect(() => {
      insertTransition(overrides);
    }).toThrow(/CHECK constraint failed/);
  });

  it("rejects a duplicate sequence for one run", () => {
    insertTransition();

    expect(() => {
      insertTransition();
    }).toThrow(/UNIQUE|PRIMARY/);
  });

  it("enforces the run foreign key and refuses to delete a run with history", () => {
    expect(() => {
      insertTransition({ run_id: "run_missing" });
    }).toThrow(/FOREIGN KEY/);
    insertTransition();

    expect(() => {
      db.exec("DELETE FROM runs WHERE id = 'run_1'");
    }).toThrow(/FOREIGN KEY/);
  });
});
