import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashArguments } from "@anton/agent-runtime";
import { migrateDatabase, openDatabase, createSqliteChatRepositories } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { canonicalJson, type Clock, type JsonValue, type RunStatus } from "@anton/domain";
import { createApprovalService, hashToolCall } from "@anton/policy";
import { afterEach, describe, expect, it } from "vitest";
import { createIdGenerator } from "../ids/create-id-generator.js";

const SECRET = "sk-LIVE-approval-argument-secret-0123456789abcdef";
const BODY_SECRET = "my private diary line that must never be stored";

const dirs: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function moveRun(
  repos: ReturnType<typeof createSqliteChatRepositories>,
  runId: string,
  path: readonly RunStatus[],
): void {
  let expected = repos.runs.get(runId)?.status ?? "received";
  for (const next of path) {
    repos.runs.transition(runId, { expected, next, reason: "request_sent" });
    expected = next;
  }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "anton-approval-int-"));
  dirs.push(dir);
  const db = openDatabase({ path: join(dir, "anton.db") });
  databases.push(db);
  migrateDatabase(db);
  let nowMs = Date.now();
  const clock: Clock & { advance(ms: number): void } = {
    now: () => new Date(nowMs),
    advance: (ms) => {
      nowMs += ms;
    },
  };
  const ids = createIdGenerator();
  const repos = createSqliteChatRepositories(db, { clock, ids });
  const conversation = repos.conversations.create({});
  const run = repos.runs.create({
    id: ids.next("run"),
    conversationId: conversation.id,
    providerId: "fake",
    modelId: null,
  });
  // Paused for approval, the only status a decision is accepted in (ADR-0039).
  moveRun(repos, run.id, [
    "context_building",
    "model_running",
    "tool_policy_check",
    "awaiting_approval",
  ]);
  const service = createApprovalService({
    approvals: repos.approvals,
    tools: {
      get: (id) =>
        id === "obsidian.create"
          ? {
              id,
              name: "Create note",
              risk: "medium",
              enabled: true,
              permissions: ["files.write"],
            }
          : undefined,
    },
    ids,
    clock,
    redact: (text) => text.replaceAll(SECRET, "[REDACTED]"),
    summaries: [
      {
        toolId: "obsidian.create",
        fields: [
          { kind: "short_text", argument: "folder", label: "Folder" },
          { kind: "length", argument: "body", label: "Body" },
        ],
      },
    ],
  });
  return { dir, db, repos, run, service, clock, ids };
}

describe("approval service on SQLite", () => {
  it("uses the same hash as the tool pipeline (one pinned format)", () => {
    const input: JsonValue = { folder: "Anton/Inbox", body: "x", tags: ["a", "b"], n: 1.5 };
    expect(hashToolCall("obsidian.create", input)).toBe(
      hashArguments("obsidian.create", canonicalJson(input)),
    );
  });

  it("runs the whole cycle: request, approve, verify, consume, replay refused", () => {
    const { service, run, repos, ids } = setup();
    const call = {
      runId: run.id,
      toolId: "obsidian.create",
      input: { folder: "Anton/Inbox", body: "hello" },
    };

    const approval = service.request(call);
    expect(service.verifyForExecution(approval.id, call.toolId, call.input)).toEqual({
      ok: false,
      reason: "pending",
    });
    service.decide(approval.id, "approve", "user");
    expect(service.verifyForExecution(approval.id, call.toolId, call.input).ok).toBe(true);
    // Resume: the run leaves the pause before the approval can be consumed.
    moveRun(repos, run.id, ["tool_running"]);

    const executionId = ids.next("exec");
    const consumed = service.consumeForExecution(approval.id, call, {
      id: executionId,
      idempotencyKey: `${run.id}:1`,
    });

    expect(consumed.outcome).toBe("consumed");
    expect(repos.toolExecutions.get(executionId)?.status).toBe("running");
    expect(repos.approvals.get(approval.id)).toMatchObject({
      status: "consumed",
      toolExecutionId: executionId,
    });
    expect(
      service.consumeForExecution(approval.id, call, {
        id: ids.next("exec"),
        idempotencyKey: `${run.id}:2`,
      }),
    ).toEqual({ outcome: "refused", reason: "consumed" });
  });

  it("stores no argument text: a secret in the arguments appears nowhere in the database files", () => {
    const { service, run, db, dir, clock } = setup();
    const input = { folder: `Anton/${SECRET}`, body: BODY_SECRET, extra: SECRET };

    const approval = service.request({ runId: run.id, toolId: "obsidian.create", input });
    service.decide(approval.id, "approve", "user");
    clock.advance(1);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    const everything = readdirSync(dir)
      .map((name) => readFileSync(join(dir, name)).toString("latin1"))
      .join("\n");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(BODY_SECRET);
    expect(everything).toContain(approval.argumentsHash);
    // The summary may show the redacted folder and the body SIZE, nothing of the text.
    expect(approval.summary).toContain(`Body: ${String(BODY_SECRET.length)} characters`);
    expect(approval.summary).toContain("[REDACTED]");
  });

  it("puts no argument text in any error it throws", () => {
    const { service, run } = setup();
    const cycle: { self?: unknown; secret: string } = { secret: SECRET };
    cycle.self = cycle;

    const errors: unknown[] = [];
    for (const attempt of [
      () =>
        service.request({ runId: run.id, toolId: "obsidian.create", input: cycle as JsonValue }),
      () => service.request({ runId: run.id, toolId: `no.${SECRET}`, input: {} }),
      () => service.decide(`apr_${SECRET}`, "approve", "user"),
    ]) {
      try {
        attempt();
      } catch (error) {
        errors.push(error);
      }
    }

    expect(errors).toHaveLength(3);
    for (const error of errors) {
      expect((error as Error).message).not.toContain(SECRET);
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET);
    }
  });

  it("survives a reopen: a pending approval is still pending and expiry still applies", () => {
    const { service, run, db, dir, clock } = setup();
    const call = { runId: run.id, toolId: "obsidian.create", input: { folder: "A", body: "b" } };
    const approval = service.request(call);
    service.decide(approval.id, "approve", "user");
    db.close();
    databases.pop();

    const reopened = openDatabase({ path: join(dir, "anton.db") });
    databases.push(reopened);
    migrateDatabase(reopened);
    const repos = createSqliteChatRepositories(reopened, { clock, ids: createIdGenerator() });

    expect(repos.approvals.get(approval.id)?.status).toBe("approved");
    clock.advance(11 * 60 * 1000);
    expect(repos.approvals.expireDue()).toEqual([approval.id]);
  });
});
