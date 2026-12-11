import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "@anton/domain";
import { createSqliteAuditLog } from "../audit/sqlite-audit-log.js";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";

// The audit metadata of an approval decision and consume carries the channel (P7-07, ADR-0057).
// SQLite only: the in-memory repositories write no audit rows.

const HASH = "a".repeat(64);
const opened: SqliteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function setup() {
  const db = openDatabase({ path: ":memory:" });
  opened.push(db);
  migrateDatabase(db);
  let at = Date.parse("2026-12-11T10:00:00.000Z");
  let n = 0;
  const clock = {
    now: () => new Date((at += 1000)),
  };
  const ids = {
    next: (prefix: string) => {
      n += 1;
      return `${prefix}_T${String(n).padStart(8, "0")}`;
    },
  };
  const audit = createSqliteAuditLog(db, { clock, ids: ids });
  const repos = createSqliteChatRepositories(db, { clock, ids: ids, audit });
  const conversation = repos.conversations.create({});
  const run = repos.runs.create({
    id: "run_A1",
    conversationId: conversation.id,
    providerId: "fake",
    modelId: null,
  });
  let expected: "received" | "context_building" | "model_running" | "tool_policy_check" =
    "received";
  for (const next of ["context_building", "model_running", "tool_policy_check"] as const) {
    repos.runs.transition(run.id, { expected, next, reason: "request_sent" });
    expected = next;
  }
  repos.runs.transition(run.id, {
    expected: "tool_policy_check",
    next: "awaiting_approval",
    reason: "request_sent",
  });
  const approval = repos.approvals.create({
    id: "apr_A1",
    runId: run.id,
    toolId: "notes.create",
    toolPermissions: ["files.write"],
    argumentsHash: HASH,
    summary: "Create note",
    expiresAt: new Date(at + 600_000).toISOString(),
  });
  return { db, repos, audit, run, approval };
}

function metadataOf(events: readonly AuditEvent[]): Record<string, unknown> | undefined {
  return events[0]?.metadata;
}

describe("approval audit channel", () => {
  it("decide with a channel writes it into approval.decided, and consume repeats it in approval.consumed", () => {
    const { repos, audit, run, approval } = setup();
    repos.approvals.decide(approval.id, "approve", "user", "telegram");
    repos.runs.transition(run.id, {
      expected: "awaiting_approval",
      next: "tool_running",
      reason: "approval_resumed",
    });
    const result = repos.approvals.consumeAndBeginExecution({
      approvalId: approval.id,
      toolId: "notes.create",
      argumentsHash: HASH,
      execution: {
        id: "exec_A1",
        runId: run.id,
        idempotencyKey: "run_A1:1",
        toolId: "notes.create",
        argumentsHash: HASH,
      },
    });
    expect(result.outcome).toBe("consumed");

    expect(metadataOf(audit.list({ type: "approval.decided" }).items)).toMatchObject({
      status: "approved",
      channel: "telegram",
    });
    expect(metadataOf(audit.list({ type: "approval.consumed" }).items)).toMatchObject({
      executionId: "exec_A1",
      channel: "telegram",
    });
  });

  it("decide without a channel writes no channel key, and the consume has none either", () => {
    const { repos, audit, approval } = setup();
    repos.approvals.decide(approval.id, "reject", "user");
    const metadata = metadataOf(audit.list({ type: "approval.decided" }).items);
    expect(metadata).toMatchObject({ status: "rejected" });
    expect(metadata).not.toHaveProperty("channel");
  });

  it("a second decision with another channel writes no second audit row and keeps the first channel", () => {
    const { repos, audit, approval } = setup();
    repos.approvals.decide(approval.id, "approve", "user", "web");
    repos.approvals.decide(approval.id, "reject", "user", "telegram");
    const rows = audit.list({ type: "approval.decided" }).items;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata).toMatchObject({ channel: "web" });
  });
});
