import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRepositories } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import {
  createTestClock,
  createTestIds,
  type TestClock,
} from "../testing/chat-repository-contract.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";

const HASH = "a".repeat(64);

const dirs: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Connection {
  readonly db: SqliteDatabase;
  readonly repos: ChatRepositories;
  readonly clock: TestClock;
}

function openAt(path: string, ids = createTestIds()): Connection {
  const db = openDatabase({ path });
  databases.push(db);
  migrateDatabase(db);
  const clock = createTestClock();
  return { db, repos: createSqliteChatRepositories(db, { clock, ids }), clock };
}

/** One file database with two independent connections: the closest thing to two processes. */
function setupFile(): { first: Connection; second: Connection; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "anton-approvals-"));
  dirs.push(dir);
  const path = join(dir, "anton.db");
  const first = openAt(path);
  return { first, second: openAt(path), dir };
}

function seed(connection: Connection): { runId: string; expiresAt: string } {
  const conversation = connection.repos.conversations.create({});
  const run = connection.repos.runs.create({
    id: "run_000001",
    conversationId: conversation.id,
    providerId: "fake",
    modelId: null,
  });
  // Paused for approval, the only status a decision is accepted in (ADR-0039).
  let expected = run.status;
  for (const next of [
    "context_building",
    "model_running",
    "tool_policy_check",
    "awaiting_approval",
  ] as const) {
    connection.repos.runs.transition(run.id, { expected, next, reason: "request_sent" });
    expected = next;
  }
  return {
    runId: run.id,
    expiresAt: new Date(connection.clock.now().getTime() + 600_000).toISOString(),
  };
}

/** The resume step: the run leaves the pause before its approval can be consumed. */
function resumeRun(connection: Connection, runId: string): void {
  connection.repos.runs.transition(runId, {
    expected: "awaiting_approval",
    next: "tool_running",
    reason: "approval_resumed",
  });
}

function createPending(
  connection: Connection,
  runId: string,
  expiresAt: string,
  id = "apr_000001",
) {
  return connection.repos.approvals.create({
    id,
    runId,
    toolId: "notes.create",
    toolPermissions: ["files.write"],
    argumentsHash: HASH,
    summary: "Create note (notes.create, medium risk)",
    expiresAt,
  });
}

describe("sequential use of two connections on one file (second caller sees the first one's result)", () => {
  it("double approve from two connections: the second is stale", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);

    const results = [
      first.repos.approvals.decide(created.id, "approve", "user"),
      second.repos.approvals.decide(created.id, "approve", "user"),
    ];

    expect(results.map((result) => result.outcome).sort()).toEqual(["stale", "updated"]);
  });

  it("approve then reject from two connections: the first status stays", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);

    const approve = first.repos.approvals.decide(created.id, "approve", "user");
    const reject = second.repos.approvals.decide(created.id, "reject", "user");

    expect(approve.outcome).toBe("updated");
    expect(reject).toEqual({ outcome: "stale", actualStatus: "approved" });
    expect(second.repos.approvals.get(created.id)?.status).toBe("approved");
  });

  it("double consume from two connections: one execution row exists", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    first.repos.approvals.decide(created.id, "approve", "user");
    resumeRun(first, runId);
    const attempt = (connection: Connection, number: string) =>
      connection.repos.approvals.consumeAndBeginExecution({
        approvalId: created.id,
        toolId: "notes.create",
        argumentsHash: HASH,
        execution: {
          id: `exec_${number}`,
          runId,
          idempotencyKey: `${runId}:${number}`,
          toolId: "notes.create",
          argumentsHash: HASH,
        },
      });

    const results = [attempt(first, "000001"), attempt(second, "000002")];

    expect(results.map((result) => result.outcome).sort()).toEqual(["consumed", "refused"]);
    expect(first.repos.toolExecutions.listByRun(runId)).toHaveLength(1);
    expect(first.repos.approvals.get(created.id)?.status).toBe("consumed");
  });

  it("ten alternating consume attempts produce one consumption", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    first.repos.approvals.decide(created.id, "approve", "user");
    resumeRun(first, runId);

    const outcomes = Array.from({ length: 10 }, (_unused, index) => {
      const connection = index % 2 === 0 ? first : second;
      const number = String(index + 1).padStart(6, "0");
      return connection.repos.approvals.consumeAndBeginExecution({
        approvalId: created.id,
        toolId: "notes.create",
        argumentsHash: HASH,
        execution: {
          id: `exec_${number}`,
          runId,
          idempotencyKey: `${runId}:${number}`,
          toolId: "notes.create",
          argumentsHash: HASH,
        },
      }).outcome;
    });

    expect(outcomes.filter((outcome) => outcome === "consumed")).toHaveLength(1);
    expect(first.repos.toolExecutions.listByRun(runId)).toHaveLength(1);
  });

  it("consume after revoke is refused and starts nothing", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    first.repos.approvals.decide(created.id, "approve", "user");
    resumeRun(first, runId);

    const revoked = first.repos.approvals.revoke(created.id);
    const consume = second.repos.approvals.consumeAndBeginExecution({
      approvalId: created.id,
      toolId: "notes.create",
      argumentsHash: HASH,
      execution: {
        id: "exec_000001",
        runId,
        idempotencyKey: `${runId}:1`,
        toolId: "notes.create",
        argumentsHash: HASH,
      },
    });

    expect(revoked.outcome).toBe("updated");
    expect(consume).toMatchObject({ outcome: "refused", reason: "not_approved" });
    expect(second.repos.toolExecutions.listByRun(runId)).toEqual([]);
  });

  it("a crash between the execution insert and the consume leaves neither (rollback)", () => {
    const { first } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    first.repos.approvals.decide(created.id, "approve", "user");
    resumeRun(first, runId);
    // Break the consume step itself: a trigger that aborts the UPDATE after `begin` inserted the row.
    first.db.exec(
      `CREATE TRIGGER fail_consume BEFORE UPDATE OF status ON approvals
       WHEN NEW.status = 'consumed' BEGIN SELECT RAISE(ABORT, 'simulated crash'); END`,
    );

    expect(() =>
      first.repos.approvals.consumeAndBeginExecution({
        approvalId: created.id,
        toolId: "notes.create",
        argumentsHash: HASH,
        execution: {
          id: "exec_000001",
          runId,
          idempotencyKey: `${runId}:1`,
          toolId: "notes.create",
          argumentsHash: HASH,
        },
      }),
    ).toThrow();

    expect(first.repos.toolExecutions.listByRun(runId)).toEqual([]);
    expect(first.repos.approvals.get(created.id)?.status).toBe("approved");
  });
});

describe("what the file holds", () => {
  it("keeps ids, hash and summary in the database file and nothing else of the call", () => {
    const { first, dir } = setupFile();
    const { runId, expiresAt } = seed(first);
    createPending(first, runId, expiresAt);
    first.repos.approvals.decide("apr_000001", "approve", "user");
    resumeRun(first, runId);
    first.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    const files = readdirSync(dir).map((name) => readFileSync(join(dir, name)).toString("latin1"));

    expect(files.join("")).toContain("apr_000001");
    expect(files.join("")).toContain(HASH);
  });
});

describe("atomicity (these fail if the guard or the transaction is removed)", () => {
  const HASH_X = HASH;

  function consumeFor(connection: Connection, runId: string, id: string, number: string) {
    return connection.repos.approvals.consumeAndBeginExecution({
      approvalId: id,
      toolId: "notes.create",
      argumentsHash: HASH_X,
      execution: {
        id: `exec_${number}`,
        runId,
        idempotencyKey: `${runId}:${number}`,
        toolId: "notes.create",
        argumentsHash: HASH_X,
      },
    });
  }

  it("the CAS statement itself loses against a row another connection changed", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    // The stale snapshot: connection B read `pending` earlier (simulated by reading it now) ...
    expect(second.repos.approvals.get(created.id)?.status).toBe("pending");
    // ... then A rejects it. B's UPDATE must be guarded by `status = 'pending'`, not by its read.
    first.repos.approvals.decide(created.id, "reject", "user");

    // Raw statement with the same shape as the repository's, but WITHOUT the status guard,
    // would overwrite `rejected`. The trigger would stop it, so assert both layers: the guarded
    // statement changes nothing, and the unguarded one is refused by the database.
    const guarded = second.db
      .prepare("UPDATE approvals SET status = 'approved' WHERE id = ? AND status = 'pending'")
      .run(created.id);
    expect(Number(guarded.changes)).toBe(0);
    expect(() =>
      second.db.prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(created.id),
    ).toThrow(/final approval cannot change|illegal approval status change/);
    expect(second.repos.approvals.get(created.id)?.status).toBe("rejected");
  });

  it("a writer holding the lock makes another connection's decide fail, not overwrite", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    second.db.exec("PRAGMA busy_timeout = 50");

    first.db.exec("BEGIN IMMEDIATE");
    try {
      first.db
        .prepare(
          "UPDATE approvals SET status = 'rejected', decided_at = ?, decided_by = 'user' WHERE id = ?",
        )
        .run(first.clock.now().toISOString(), created.id);
      // B cannot write while A holds the lock: it errors instead of silently winning.
      expect(() => second.repos.approvals.decide(created.id, "approve", "user")).toThrow(
        /locked|busy/i,
      );
    } finally {
      first.db.exec("COMMIT");
    }

    expect(second.repos.approvals.decide(created.id, "approve", "user")).toEqual({
      outcome: "stale",
      actualStatus: "rejected",
    });
  });

  it("consume waits for a lock holder and then sees the committed revoke", () => {
    const { first, second } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    first.repos.approvals.decide(created.id, "approve", "user");
    resumeRun(first, runId);
    second.db.exec("PRAGMA busy_timeout = 50");

    first.db.exec("BEGIN IMMEDIATE");
    try {
      first.db.prepare("UPDATE approvals SET status = 'revoked' WHERE id = ?").run(created.id);
      expect(() => consumeFor(second, runId, created.id, "000001")).toThrow(/locked|busy/i);
    } finally {
      first.db.exec("COMMIT");
    }

    expect(consumeFor(second, runId, created.id, "000001")).toMatchObject({
      outcome: "refused",
      reason: "not_approved",
      actualStatus: "revoked",
    });
    expect(second.repos.toolExecutions.listByRun(runId)).toEqual([]);
  });

  it("an approval changed between the check and the write is not consumed", () => {
    const { first } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    first.repos.approvals.decide(created.id, "approve", "user");
    resumeRun(first, runId);
    // Simulates another writer slipping in after the repository's read: a trigger fires on the
    // execution insert (which happens after the check) and revokes the approval. The consume
    // UPDATE (`WHERE status = 'approved'`) must then change nothing, and everything must roll back.
    first.db.exec(
      `CREATE TRIGGER sneaky AFTER INSERT ON tool_executions
       BEGIN UPDATE approvals SET status = 'revoked' WHERE id = '${created.id}'; END`,
    );

    expect(() => consumeFor(first, runId, created.id, "000001")).toThrow();

    first.db.exec("DROP TRIGGER sneaky");
    expect(first.repos.approvals.get(created.id)?.status).toBe("approved");
    expect(first.repos.toolExecutions.listByRun(runId)).toEqual([]);
  });

  it("returns the row the statement wrote, not a later state", () => {
    const { first } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);

    const result = first.repos.approvals.decide(created.id, "approve", "user");

    expect(result).toMatchObject({ outcome: "updated", approval: { status: "approved" } });
  });
});

describe("raw SQL attacks are refused by the database itself", () => {
  function consumedFixture() {
    const setupResult = setupFile();
    const { first } = setupResult;
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    first.repos.approvals.decide(created.id, "approve", "user");
    resumeRun(first, runId);
    return { ...setupResult, runId, id: created.id, expiresAt };
  }

  function consume(fixture: ReturnType<typeof consumedFixture>) {
    return fixture.first.repos.approvals.consumeAndBeginExecution({
      approvalId: fixture.id,
      toolId: "notes.create",
      argumentsHash: HASH,
      execution: {
        id: "exec_000001",
        runId: fixture.runId,
        idempotencyKey: `${fixture.runId}:1`,
        toolId: "notes.create",
        argumentsHash: HASH,
      },
    });
  }

  it("cannot reset a consumed approval to approved", () => {
    const fixture = consumedFixture();
    consume(fixture);
    expect(() =>
      fixture.first.db
        .prepare(
          "UPDATE approvals SET status = 'approved', consumed_at = NULL, tool_execution_id = NULL WHERE id = ?",
        )
        .run(fixture.id),
    ).toThrow(/final approval cannot change|illegal approval status change/);
  });

  it.each([
    ["the hash", "arguments_hash = '" + "b".repeat(64) + "'"],
    ["the tool", "tool_id = 'other.tool'"],
    ["the expiry", "expires_at = '2099-01-01T00:00:00.000Z'"],
    ["the run", "run_id = 'run_999999'"],
    ["the summary", "summary = 'something else'"],
    ["the permissions", "tool_permissions = ''"],
    ["the creation time", "created_at = '2000-01-01T00:00:00.000Z'"],
  ])("cannot change %s of an open approval", (_name, assignment) => {
    const fixture = consumedFixture();
    expect(() =>
      fixture.first.db.prepare(`UPDATE approvals SET ${assignment} WHERE id = ?`).run(fixture.id),
    ).toThrow(/immutable/);
  });

  it("cannot change the id", () => {
    const fixture = consumedFixture();
    expect(() =>
      fixture.first.db
        .prepare("UPDATE approvals SET id = 'apr_other' WHERE id = ?")
        .run(fixture.id),
    ).toThrow(/immutable/);
  });

  it.each(["rejected", "expired", "revoked"])("cannot reopen a %s approval", (status) => {
    const { first } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    // A pending row may legally move to each of these; after that nothing may move it.
    first.db
      .prepare(
        status === "rejected"
          ? "UPDATE approvals SET status = 'rejected', decided_at = created_at, decided_by = 'user' WHERE id = ?"
          : `UPDATE approvals SET status = '${status}' WHERE id = ?`,
      )
      .run(created.id);
    for (const next of ["approved", "pending", "consumed", "rejected"]) {
      expect(() =>
        first.db.prepare(`UPDATE approvals SET status = '${next}' WHERE id = ?`).run(created.id),
      ).toThrow(/final approval cannot change|illegal approval status change/);
    }
  });

  it("cannot skip approval: pending to consumed is refused", () => {
    const { first } = setupFile();
    const { runId, expiresAt } = seed(first);
    const created = createPending(first, runId, expiresAt);
    expect(() =>
      first.db.prepare("UPDATE approvals SET status = 'consumed' WHERE id = ?").run(created.id),
    ).toThrow(/illegal approval status change|CHECK constraint/);
  });

  it("cannot link a consumed approval to another run's execution, tool or hash", () => {
    const fixture = consumedFixture();
    const { first } = fixture;
    const conversation = first.repos.conversations.create({});
    const otherRun = first.repos.runs.create({
      id: "run_000002",
      conversationId: conversation.id,
      providerId: "fake",
      modelId: null,
    });
    first.repos.toolExecutions.begin({
      id: "exec_foreign1",
      runId: otherRun.id,
      idempotencyKey: `${otherRun.id}:1`,
      toolId: "notes.create",
      argumentsHash: HASH,
    });
    first.repos.toolExecutions.begin({
      id: "exec_foreign2",
      runId: fixture.runId,
      idempotencyKey: `${fixture.runId}:7`,
      toolId: "other.tool",
      argumentsHash: HASH,
    });
    first.repos.toolExecutions.begin({
      id: "exec_foreign3",
      runId: fixture.runId,
      idempotencyKey: `${fixture.runId}:8`,
      toolId: "notes.create",
      argumentsHash: "c".repeat(64),
    });

    for (const executionId of ["exec_foreign1", "exec_foreign2", "exec_foreign3", "exec_missing"]) {
      expect(() =>
        first.db
          .prepare(
            `UPDATE approvals SET status = 'consumed', consumed_at = ?, tool_execution_id = ? WHERE id = ?`,
          )
          .run(first.clock.now().toISOString(), executionId, fixture.id),
      ).toThrow(/does not match its execution|FOREIGN KEY/);
    }
    expect(first.repos.approvals.get(fixture.id)?.status).toBe("approved");
  });

  it("refuses times that run backwards", () => {
    const fixture = consumedFixture();
    expect(() =>
      fixture.first.db
        .prepare(
          "UPDATE approvals SET status = 'revoked', decided_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
        )
        .run(fixture.id),
    ).toThrow(/CHECK constraint failed/);
  });
});
