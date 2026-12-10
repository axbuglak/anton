import {
  AuditError,
  type AuditSink,
  type ChatRepositories,
  type Clock,
  type IdGenerator,
  type NewAuditEvent,
} from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteChatRepositories } from "../chat/create-sqlite-chat-repositories.js";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createSqliteAuditLog } from "./sqlite-audit-log.js";

const HASH = "b".repeat(64);
let now = Date.parse("2026-03-04T05:06:07.000Z");
const clock: Clock = { now: () => new Date(now) };

function createIds(): IdGenerator {
  let n = 0;
  return {
    next: (prefix) => {
      n += 1;
      return `${prefix}_${String(n).padStart(6, "0")}`;
    },
  };
}

const openDatabases: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of openDatabases.splice(0)) db.close();
});

/** A sink that stores through the real log until told to fail for one event type. */
function switchableSink(db: SqliteDatabase, ids: IdGenerator) {
  const real = createSqliteAuditLog(db, { clock, ids });
  const state = { failOn: undefined as string | undefined };
  const sink: AuditSink = {
    record: (event: NewAuditEvent) => {
      if (event.type === state.failOn) throw new AuditError("write_failed");
      real.record(event);
    },
    recordTelemetry: (event: NewAuditEvent) => {
      if (event.type === state.failOn) return;
      real.recordTelemetry(event);
    },
  };
  return { sink, state, real };
}

function setup() {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  const ids = createIds();
  const { sink, state, real } = switchableSink(db, ids);
  const repos: ChatRepositories = createSqliteChatRepositories(db, { clock, ids, audit: sink });
  const conversation = repos.conversations.create({});
  const run = repos.runs.create({
    id: "run_000001",
    conversationId: conversation.id,
    providerId: "fake",
    modelId: null,
  });
  let expected: "received" | "context_building" | "model_running" | "tool_policy_check" =
    "received";
  for (const next of [
    "context_building",
    "model_running",
    "tool_policy_check",
    "awaiting_approval",
  ] as const) {
    repos.runs.transition(run.id, { expected, next, reason: "request_sent" });
    expected = next as typeof expected;
  }
  return { db, repos, state, real, runId: run.id };
}

function createApproval(repos: ChatRepositories, runId: string) {
  return repos.approvals.create({
    id: "apr_000001",
    runId,
    toolId: "notes.create",
    toolPermissions: ["files.write"],
    argumentsHash: HASH,
    summary: "Create note (notes.create, medium risk)",
    expiresAt: new Date(now + 600_000).toISOString(),
  });
}

describe("audit rows commit with the state change they describe", () => {
  it("a failed audit write rolls the approval INSERT back", () => {
    const { repos, state, real, runId } = setup();
    state.failOn = "approval.created";
    expect(() => createApproval(repos, runId)).toThrow(AuditError);
    expect(repos.approvals.get("apr_000001")).toBeNull();
    expect(real.list({ type: "approval.created" }).items).toEqual([]);
  });

  it("a failed audit write rolls the decision back: still pending, no audit row", () => {
    const { repos, state, real, runId } = setup();
    createApproval(repos, runId);
    state.failOn = "approval.decided";
    expect(() => repos.approvals.decide("apr_000001", "approve", "user")).toThrow(AuditError);
    expect(repos.approvals.get("apr_000001")?.status).toBe("pending");
    expect(real.list({ type: "approval.decided" }).items).toEqual([]);
  });

  it("a failed audit write rolls the consume back: no consumption and no execution row", () => {
    const { repos, state, real, runId } = setup();
    createApproval(repos, runId);
    repos.approvals.decide("apr_000001", "approve", "user");
    repos.runs.transition(runId, {
      expected: "awaiting_approval",
      next: "tool_running",
      reason: "approval_resumed",
    });
    state.failOn = "approval.consumed";
    expect(() =>
      repos.approvals.consumeAndBeginExecution({
        approvalId: "apr_000001",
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
    ).toThrow(AuditError);
    expect(repos.approvals.get("apr_000001")).toMatchObject({
      status: "approved",
      toolExecutionId: null,
    });
    expect(repos.toolExecutions.get("exec_000001")).toBeNull();
    expect(real.list({ type: "approval.consumed" }).items).toEqual([]);
    // Once the sink works again the same consume succeeds exactly once.
    state.failOn = undefined;
    const retry = repos.approvals.consumeAndBeginExecution({
      approvalId: "apr_000001",
      toolId: "notes.create",
      argumentsHash: HASH,
      execution: {
        id: "exec_000002",
        runId,
        idempotencyKey: `${runId}:1`,
        toolId: "notes.create",
        argumentsHash: HASH,
      },
    });
    expect(retry.outcome).toBe("consumed");
    expect(real.list({ type: "approval.consumed" }).items).toHaveLength(1);
  });

  it("a failed audit write rolls an expiry sweep back", () => {
    const { repos, state, real, runId } = setup();
    createApproval(repos, runId);
    now += 700_000;
    state.failOn = "approval.expired";
    expect(() => repos.approvals.expireDue()).toThrow(AuditError);
    expect(repos.approvals.get("apr_000001")?.status).toBe("pending");
    state.failOn = undefined;
    expect(repos.approvals.expireDue()).toEqual(["apr_000001"]);
    expect(real.list({ type: "approval.expired" }).items).toHaveLength(1);
  });

  it("a failed audit write rolls a single expire back", () => {
    const { repos, state, real, runId } = setup();
    createApproval(repos, runId);
    now += 700_000;
    state.failOn = "approval.expired";
    expect(() => repos.approvals.expire("apr_000001")).toThrow(AuditError);
    expect(repos.approvals.get("apr_000001")?.status).toBe("pending");
    expect(real.list({ type: "approval.expired" }).items).toEqual([]);
  });

  it("a failed audit write rolls a revoke back", () => {
    const { repos, state, real, runId } = setup();
    createApproval(repos, runId);
    state.failOn = "approval.revoked";
    expect(() => repos.approvals.revoke("apr_000001")).toThrow(AuditError);
    expect(repos.approvals.get("apr_000001")?.status).toBe("pending");
    expect(real.list({ type: "approval.revoked" }).items).toEqual([]);
  });

  it("telemetry is best effort: a failing run.started audit does not stop the run", () => {
    const { repos, state, real } = setup();
    state.failOn = "run.started";
    const conversation = repos.conversations.create({});
    const run = repos.runs.create({
      id: "run_000002",
      conversationId: conversation.id,
      providerId: "fake",
      modelId: null,
    });
    expect(run.status).toBe("received");
    expect(real.list({ runId: "run_000002", type: "run.started" }).items).toEqual([]);
  });
});
