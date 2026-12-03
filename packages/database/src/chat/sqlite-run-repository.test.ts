import { CorruptRowError, RepositoryError, type ChatRepositories, type Run } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createTestClock, createTestIds } from "../testing/chat-repository-contract.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";
import { createSqliteRunRepository } from "./sqlite-run-repository.js";

const SECRET = "SECRET-run-marker-must-not-leak";

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

interface Fixture {
  readonly db: SqliteDatabase;
  readonly repos: ChatRepositories;
}

function setup(): Fixture {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  const repos = createSqliteChatRepositories(db, {
    clock: createTestClock(),
    ids: createTestIds(),
  });
  return { db, repos };
}

function createRun(fixture: Fixture, id = "run_000001"): Run {
  const conversation = fixture.repos.conversations.create({});
  return fixture.repos.runs.create({
    id,
    conversationId: conversation.id,
    providerId: "fake",
    modelId: null,
  });
}

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function countRows(db: SqliteDatabase, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.["total"]);
}

// A trigger that aborts the history insert stands in for any failure after the run row was written.
function failHistoryInsertWhen(db: SqliteDatabase, condition: string): void {
  db.exec(
    `CREATE TRIGGER fail_history BEFORE INSERT ON run_transitions WHEN ${condition}
     BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
  );
}

// The CHECK constraints stop most bad values, so corruption tests switch them off for the raw write only.
function corruptRow(db: SqliteDatabase, sql: string, ...parameters: string[]): void {
  db.exec("PRAGMA ignore_check_constraints = ON");
  db.prepare(sql).run(...parameters);
  db.exec("PRAGMA ignore_check_constraints = OFF");
}

describe("sqlite run repository rollback", () => {
  it("rolls the run row back when its history row cannot be written", () => {
    const fixture = setup();
    const run = createRun(fixture);
    failHistoryInsertWhen(fixture.db, "NEW.sequence = 2");

    expect(() =>
      fixture.repos.runs.transition(run.id, {
        expected: "received",
        next: "context_building",
        reason: "input_stored",
      }),
    ).toThrow(/injected failure/);

    expect(fixture.repos.runs.get(run.id)).toEqual(run);
    expect(fixture.repos.runs.listTransitions(run.id)).toHaveLength(1);
    expect(fixture.db.isTransaction).toBe(false);
  });

  it("does not leave a run behind when its first history row cannot be written", () => {
    const fixture = setup();
    const conversation = fixture.repos.conversations.create({});
    failHistoryInsertWhen(fixture.db, "NEW.sequence = 1");

    expect(() =>
      fixture.repos.runs.create({
        id: "run_000001",
        conversationId: conversation.id,
        providerId: "fake",
        modelId: null,
      }),
    ).toThrow(/injected failure/);

    expect(countRows(fixture.db, "runs")).toBe(0);
    expect(countRows(fixture.db, "run_transitions")).toBe(0);
  });

  it("interrupts all runs or none", () => {
    const fixture = setup();
    const first = createRun(fixture, "run_000001");
    const second = createRun(fixture, "run_000002");
    failHistoryInsertWhen(
      fixture.db,
      "NEW.run_id = 'run_000002' AND NEW.to_status = 'interrupted'",
    );

    expect(() => fixture.repos.runs.interruptUnfinished("server_restart")).toThrow(
      /injected failure/,
    );

    expect(fixture.repos.runs.get(first.id)).toEqual(first);
    expect(fixture.repos.runs.get(second.id)).toEqual(second);
    expect(countRows(fixture.db, "run_transitions")).toBe(2);
  });
});

describe("sqlite run repository unique index backstop", () => {
  it("maps a unique violation from a racing writer to run_already_active", () => {
    const fixture = setup();
    const first = createRun(fixture);
    // Hides the in-transaction check, as a writer on another connection would not see the other's row.
    const activeLookup = "WHERE conversation_id = ? AND status IN";
    const blind = {
      prepare: (sql: string) =>
        sql.includes(activeLookup) ? { get: () => undefined } : fixture.db.prepare(sql),
      exec: (sql: string) => {
        fixture.db.exec(sql);
      },
      get isTransaction() {
        return fixture.db.isTransaction;
      },
    } as unknown as SqliteDatabase;
    const repository = createSqliteRunRepository(blind, {
      clock: createTestClock(),
      ids: createTestIds(),
    });

    const error = errorOf(() =>
      repository.create({
        id: "run_000002",
        conversationId: first.conversationId,
        providerId: "fake",
        modelId: null,
      }),
    );

    expect(error).toBeInstanceOf(RepositoryError);
    expect(error).toMatchObject({ code: "run_already_active" });
    expect(fixture.repos.runs.get("run_000002")).toBeNull();
  });
});

describe("corrupt run rows", () => {
  function expectCorrupt(error: unknown, rowId: string, column: string): void {
    expect(error).toBeInstanceOf(CorruptRowError);
    expect(error).toMatchObject({ code: "corrupt_row", rowId, column });
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error));
    expect(text).not.toContain(SECRET);
    expect((error as Error).cause).toBeUndefined();
  }

  const cases: readonly [string, string, string][] = [
    ["a bad status", `UPDATE runs SET status = '${SECRET}' WHERE id = ?`, "status"],
    ["a bad started_at", `UPDATE runs SET started_at = '${SECRET}' WHERE id = ?`, "started_at"],
    ["a bad updated_at", `UPDATE runs SET updated_at = '${SECRET}' WHERE id = ?`, "updated_at"],
    [
      "a bad completed_at",
      `UPDATE runs SET completed_at = '${SECRET}' WHERE id = ?`,
      "completed_at",
    ],
    ["a bad error code", `UPDATE runs SET error_code = '${SECRET}' WHERE id = ?`, "error_code"],
    ["a bad retryable flag", "UPDATE runs SET error_retryable = 7 WHERE id = ?", "error_retryable"],
    [
      "a bad finish reason",
      `UPDATE runs SET finish_reason = '${SECRET}' WHERE id = ?`,
      "finish_reason",
    ],
    [
      "a bad token count",
      "UPDATE runs SET input_tokens = -1, output_tokens = 1 WHERE id = ?",
      "input_tokens",
    ],
    ["one token count alone", "UPDATE runs SET input_tokens = 5 WHERE id = ?", "input_tokens"],
    ["a cost without tokens", "UPDATE runs SET cost_usd = 1.5 WHERE id = ?", "input_tokens"],
    ["an empty provider", "UPDATE runs SET provider_id = '' WHERE id = ?", "provider_id"],
  ];

  it.each(cases)("reports %s without leaking the content", (_label, sql, column) => {
    const fixture = setup();
    const run = createRun(fixture);
    corruptRow(fixture.db, sql, run.id);

    expectCorrupt(
      errorOf(() => fixture.repos.runs.get(run.id)),
      run.id,
      column,
    );
  });

  it("reports a corrupt run found while transitioning, and changes nothing", () => {
    const fixture = setup();
    const run = createRun(fixture);
    corruptRow(fixture.db, `UPDATE runs SET provider_id = '' WHERE id = ?`, run.id);

    const error = errorOf(() =>
      fixture.repos.runs.transition(run.id, {
        expected: "received",
        next: "cancelled",
        reason: "user_cancel",
      }),
    );

    expectCorrupt(error, run.id, "provider_id");
    expect(countRows(fixture.db, "run_transitions")).toBe(1);
  });

  it("reports a corrupt history row by run id and column", () => {
    const fixture = setup();
    const run = createRun(fixture);
    corruptRow(
      fixture.db,
      `UPDATE run_transitions SET reason = '${SECRET}' WHERE run_id = ?`,
      run.id,
    );
    // The reason column is only length-checked in SQL, so a free-text value is storable and must be refused on read.
    expectCorrupt(
      errorOf(() => fixture.repos.runs.listTransitions(run.id)),
      run.id,
      "reason",
    );
  });
});
