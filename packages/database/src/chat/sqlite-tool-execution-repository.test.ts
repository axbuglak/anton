import { CorruptRowError, RepositoryError, type ChatRepositories, type Run } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createTestClock, createTestIds } from "../testing/chat-repository-contract.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";
import { createSqliteToolExecutionRepository } from "./sqlite-tool-execution-repository.js";

const SECRET = "SECRET-tool-execution-marker-must-not-leak";
const HASH = "ab".repeat(32);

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

function begin(fixture: Fixture, run: Run, number = 1) {
  return fixture.repos.toolExecutions.begin({
    id: `exec_${String(number).padStart(6, "0")}`,
    runId: run.id,
    idempotencyKey: `${run.id}:${String(number)}`,
    toolId: "notes.search",
    argumentsHash: HASH,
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

// The CHECK constraints stop most bad values, so corruption tests switch them off for the raw write only.
function corruptRow(db: SqliteDatabase, sql: string, ...parameters: string[]): void {
  db.exec("PRAGMA ignore_check_constraints = ON");
  db.prepare(sql).run(...parameters);
  db.exec("PRAGMA ignore_check_constraints = OFF");
}

function passThrough(target: SqliteDatabase, property: string | symbol): unknown {
  const value: unknown = Reflect.get(target, property);
  return typeof value === "function" ? (value as () => unknown).bind(target) : value;
}

/**
 * A handle that cannot see existing idempotency keys, like a writer whose check ran before
 * another connection committed. Only the UNIQUE constraint can then catch the duplicate.
 */
function blindToKeys(db: SqliteDatabase): SqliteDatabase {
  return new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        return passThrough(target, property);
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        return sql.includes("WHERE idempotency_key = ?")
          ? { get: () => undefined, run: () => undefined, all: () => [] }
          : statement;
      };
    },
  });
}

/** A handle whose insert writes an unknown status, which only the table's CHECK can refuse. */
function withBogusStatus(db: SqliteDatabase): SqliteDatabase {
  const STATUS_PARAMETER = 4;
  return new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        return passThrough(target, property);
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.startsWith("INSERT INTO tool_executions")) {
          return statement;
        }
        return {
          run: (...parameters: never[]) => {
            const changed = [...parameters];
            changed[STATUS_PARAMETER] = "bogus" as never;
            return statement.run(...changed);
          },
        };
      };
    },
  });
}

describe("sqlite tool execution repository faults", () => {
  it("maps the UNIQUE backstop to duplicate_tool_execution when another writer won the race", () => {
    const fixture = setup();
    const run = createRun(fixture);
    begin(fixture, run);
    const racing = createSqliteToolExecutionRepository(blindToKeys(fixture.db), {
      clock: createTestClock(),
      ids: createTestIds(),
    });

    const error = errorOf(() =>
      racing.begin({
        id: "exec_000002",
        runId: run.id,
        idempotencyKey: `${run.id}:1`,
        toolId: "notes.search",
        argumentsHash: HASH,
      }),
    );

    expect(error).toBeInstanceOf(RepositoryError);
    expect(error).toMatchObject({ code: "duplicate_tool_execution" });
    expect((error as Error).message).not.toMatch(/UNIQUE|constraint|idempotency/i);
  });

  it("never lets a raw CHECK error out, but a fixed invalid_tool_execution", () => {
    const fixture = setup();
    const run = createRun(fixture);
    const bypassing = createSqliteToolExecutionRepository(withBogusStatus(fixture.db), {
      clock: createTestClock(),
      ids: createTestIds(),
    });

    const error = errorOf(() =>
      bypassing.begin({
        id: "exec_000001",
        runId: run.id,
        idempotencyKey: `${run.id}:1`,
        toolId: "notes.search",
        argumentsHash: HASH,
      }),
    );

    expect(error).toBeInstanceOf(RepositoryError);
    expect(error).toMatchObject({ code: "invalid_tool_execution" });
    expect((error as Error).message).not.toMatch(/CHECK|constraint|status/i);
  });

  it("leaves a running row running when the completing write fails", () => {
    const fixture = setup();
    const started = begin(fixture, createRun(fixture));
    fixture.db.exec(
      `CREATE TRIGGER fail_update BEFORE UPDATE ON tool_executions
       BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    );

    expect(() =>
      fixture.repos.toolExecutions.complete(started.id, { status: "timed_out" }),
    ).toThrow(/injected failure/);

    expect(fixture.repos.toolExecutions.get(started.id)).toEqual(started);
  });

  it("interrupts all running rows or none when one of them cannot be updated", () => {
    const fixture = setup();
    const run = createRun(fixture);
    const first = begin(fixture, run, 1);
    const second = begin(fixture, run, 2);
    fixture.db.exec(
      `CREATE TRIGGER fail_second BEFORE UPDATE ON tool_executions WHEN OLD.id = '${second.id}'
       BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    );

    expect(() => fixture.repos.toolExecutions.interruptRunning()).toThrow(/injected failure/);

    expect(fixture.repos.toolExecutions.get(first.id)?.status).toBe("running");
    expect(fixture.repos.toolExecutions.get(second.id)?.status).toBe("running");
    expect(fixture.db.isTransaction).toBe(false);
  });

  it("refuses to delete a run that has tool executions", () => {
    const fixture = setup();
    const run = createRun(fixture);
    begin(fixture, run);

    expect(() => {
      fixture.db.exec(`DELETE FROM runs WHERE id = '${run.id}'`);
    }).toThrow(/FOREIGN KEY/);
  });
});

describe("corrupt tool execution rows", () => {
  function expectCorrupt(error: unknown, rowId: string, column: string): void {
    expect(error).toBeInstanceOf(CorruptRowError);
    expect(error).toMatchObject({ code: "corrupt_row", rowId, column });
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error));
    expect(text).not.toContain(SECRET);
    expect((error as Error).cause).toBeUndefined();
  }

  const cases: readonly [string, string, string][] = [
    ["a bad status", `UPDATE tool_executions SET status = '${SECRET}' WHERE id = ?`, "status"],
    [
      "a bad started_at",
      `UPDATE tool_executions SET started_at = '${SECRET}' WHERE id = ?`,
      "started_at",
    ],
    [
      "a bad completed_at",
      `UPDATE tool_executions SET status = 'timed_out', completed_at = '${SECRET}' WHERE id = ?`,
      "completed_at",
    ],
    [
      "a bad rejection reason",
      `UPDATE tool_executions SET status = 'rejected', completed_at = started_at, rejection_reason = '${SECRET}' WHERE id = ?`,
      "rejection_reason",
    ],
    [
      "a bad failure code",
      `UPDATE tool_executions SET status = 'failed', completed_at = started_at, failure_code = '${SECRET}' WHERE id = ?`,
      "failure_code",
    ],
    [
      "a bad hash",
      `UPDATE tool_executions SET arguments_hash = '${SECRET}' WHERE id = ?`,
      "arguments_hash",
    ],
    [
      "a bad result size",
      "UPDATE tool_executions SET status = 'succeeded', completed_at = started_at, result_chars = -1 WHERE id = ?",
      "result_chars",
    ],
    ["a bad truncated flag", "UPDATE tool_executions SET truncated = 7 WHERE id = ?", "truncated"],
    [
      "a running row that has completed_at",
      "UPDATE tool_executions SET completed_at = started_at WHERE id = ?",
      "completed_at",
    ],
    [
      "a succeeded row without a result size",
      "UPDATE tool_executions SET status = 'succeeded', completed_at = started_at WHERE id = ?",
      "result_chars",
    ],
    [
      "a running row without a hash",
      "UPDATE tool_executions SET arguments_hash = NULL WHERE id = ?",
      "arguments_hash",
    ],
  ];

  it.each(cases)("reports %s without leaking the content", (_label, sql, column) => {
    const fixture = setup();
    const started = begin(fixture, createRun(fixture));
    corruptRow(fixture.db, sql, started.id);

    expectCorrupt(
      errorOf(() => fixture.repos.toolExecutions.get(started.id)),
      started.id,
      column,
    );
    expectCorrupt(
      errorOf(() => fixture.repos.toolExecutions.listByRun(started.runId)),
      started.id,
      column,
    );
  });

  it("reports a corrupt row found while completing, and leaves it as it was", () => {
    const fixture = setup();
    const started = begin(fixture, createRun(fixture));
    corruptRow(
      fixture.db,
      `UPDATE tool_executions SET started_at = '${SECRET}' WHERE id = ?`,
      started.id,
    );

    const error = errorOf(() =>
      fixture.repos.toolExecutions.complete(started.id, { status: "timed_out" }),
    );

    expectCorrupt(error, started.id, "started_at");
  });
});
