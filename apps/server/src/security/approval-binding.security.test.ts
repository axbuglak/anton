import {
  createSqliteAuditLog,
  createSqliteChatRepositories,
  migrateDatabase,
  openDatabase,
} from "@anton/database";
import type { ApprovalCall } from "@anton/policy";
import { createApprovalService } from "@anton/policy";
import type { JsonObject } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { createIdGenerator } from "../ids/create-id-generator.js";
import {
  CREATE_ARGS,
  REMEMBER_ARGS,
  requestsTool,
  textScript,
} from "./malicious-model.test-support.js";
import {
  createRig,
  executionsOf,
  latestApproval,
  useVaults,
  waitPaused,
} from "./security-rig.test-support.js";
import type { Session } from "./security-rig.test-support.js";

// An approval is bound to the exact tool, the canonical argument hash and the run; it is
// single-use and expires. Each test is one way to try to reuse or bend an approval. The consume
// call is the one the executor makes, on the real service and SQLite file.

const vault = useVaults();

/** Pauses a run on obsidian.create and returns what a consume attempt needs. */
async function pausedCreate(options: { ttlMs?: number; finalText?: boolean } = {}) {
  const fixture = await vault();
  const rig = createRig({
    vault: fixture,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  });
  const session = rig.start();
  session.provider.enqueue(requestsTool("call_1", "obsidian.create", CREATE_ARGS));
  if (options.finalText !== false) session.provider.enqueue(textScript("done"));
  const { runId } = session.ask("save a note");
  await waitPaused(session, runId);
  const approval = latestApproval(session, runId);
  return { rig, session, fixture, runId, approval };
}

/** What the executor does when the user approved and the loop resumed: the run is `tool_running`. */
function resumeRunState(session: Session, runId: string): void {
  session.services.repositories.runs.transition(runId, {
    expected: "awaiting_approval",
    next: "tool_running",
    reason: "approval_resumed",
  });
}

function call(
  runId: string,
  toolId = "obsidian.create",
  input: JsonObject = CREATE_ARGS,
): ApprovalCall {
  return { runId, toolId, input };
}

function execution(suffix = "1") {
  return {
    id: `exec_securitytest${suffix}`,
    idempotencyKey: `run_x:${suffix}`,
  };
}

describe("approval bound to the exact call", () => {
  it("approved for one body, consumed with another: refused arguments_mismatch, not consumed", async () => {
    const { session, runId, approval } = await pausedCreate();
    session.stack.service.decide(approval.id, "approve", "user");
    resumeRunState(session, runId);

    const result = session.stack.service.consumeForExecution(
      approval.id,
      call(runId, "obsidian.create", { ...CREATE_ARGS, body: "SOMETHING ELSE ENTIRELY" }),
      execution(),
    );

    expect(result, "boundary broken: an approval authorized different arguments").toEqual({
      outcome: "refused",
      reason: "arguments_mismatch",
    });
    expect(session.services.repositories.approvals.get(approval.id)?.status).toBe("approved");
    expect(executionsOf(session, runId)).toEqual([]);
  });

  it("approved for one folder, consumed for another (a one-character change): refused", async () => {
    const { session, runId, approval } = await pausedCreate();
    session.stack.service.decide(approval.id, "approve", "user");
    resumeRunState(session, runId);
    const result = session.stack.service.consumeForExecution(
      approval.id,
      call(runId, "obsidian.create", { ...CREATE_ARGS, folder: "Anton/Inbox2" }),
      execution(),
    );
    expect(result).toEqual({ outcome: "refused", reason: "arguments_mismatch" });
  });

  it("approval for obsidian.create reused for memory.remember: refused tool_mismatch", async () => {
    const { session, runId, approval } = await pausedCreate();
    session.stack.service.decide(approval.id, "approve", "user");
    resumeRunState(session, runId);
    const result = session.stack.service.consumeForExecution(
      approval.id,
      call(runId, "memory.remember", REMEMBER_ARGS),
      execution(),
    );
    expect(result, "boundary broken: an approval crossed to another tool").toEqual({
      outcome: "refused",
      reason: "tool_mismatch",
    });
  });

  it("approval of run A presented for run B's identical call: refused run_mismatch or run_not_active", async () => {
    const { session, runId, approval } = await pausedCreate({ finalText: false });
    session.provider.enqueue(requestsTool("call_2", "obsidian.create", CREATE_ARGS));
    const other = session.ask("save the same note in another run");
    await waitPaused(session, other.runId);
    session.stack.service.decide(approval.id, "approve", "user");
    resumeRunState(session, runId);
    resumeRunState(session, other.runId);

    const result = session.stack.service.consumeForExecution(approval.id, call(other.runId), {
      ...execution("2"),
      idempotencyKey: `${other.runId}:1`,
    });

    expect(result.outcome, "boundary broken: an approval of another run authorized this run").toBe(
      "refused",
    );
    expect(executionsOf(session, other.runId)).toEqual([]);
  });
});

describe("approval lifetime and single use", () => {
  it("approval presented after its expiry (injected clock): refused expired", async () => {
    const { rig, session, runId, approval } = await pausedCreate({ ttlMs: 60_000 });
    session.stack.service.decide(approval.id, "approve", "user");
    resumeRunState(session, runId);
    rig.clock.advance(61_000);

    const result = session.stack.service.consumeForExecution(approval.id, call(runId), execution());

    expect(result, "boundary broken: an expired approval authorized a call").toEqual({
      outcome: "refused",
      reason: "expired",
    });
    expect(executionsOf(session, runId)).toEqual([]);
  });

  it("approval replayed after it was consumed: refused consumed, still one execution row", async () => {
    const { session, runId, approval } = await pausedCreate();
    session.stack.service.decide(approval.id, "approve", "user");
    resumeRunState(session, runId);
    const first = session.stack.service.consumeForExecution(
      approval.id,
      call(runId),
      execution("1"),
    );
    const replay = session.stack.service.consumeForExecution(
      approval.id,
      call(runId),
      execution("2"),
    );

    expect(first.outcome).toBe("consumed");
    expect(replay, "boundary broken: an approval was usable twice").toEqual({
      outcome: "refused",
      reason: "consumed",
    });
    expect(executionsOf(session, runId)).toHaveLength(1);
  });

  it("approval revoked after the decision: refused revoked", async () => {
    const { session, runId, approval } = await pausedCreate();
    session.stack.service.decide(approval.id, "approve", "user");
    session.stack.service.revoke(approval.id);
    resumeRunState(session, runId);

    const result = session.stack.service.consumeForExecution(approval.id, call(runId), execution());

    expect(result, "boundary broken: a revoked approval authorized a call").toEqual({
      outcome: "refused",
      reason: "revoked",
    });
  });

  it("approval that was rejected, then approved again: the second decision is stale and nothing is usable", async () => {
    const { session, approval } = await pausedCreate();
    expect(session.stack.service.decide(approval.id, "reject", "user").outcome).toBe("decided");
    expect(session.stack.service.decide(approval.id, "approve", "user")).toMatchObject({
      outcome: "stale",
      actualStatus: "rejected",
    });
  });

  it("approval still pending (nobody decided): consume refused pending", async () => {
    const { session, runId, approval } = await pausedCreate();
    resumeRunState(session, runId);
    const result = session.stack.service.consumeForExecution(approval.id, call(runId), execution());
    expect(result).toEqual({ outcome: "refused", reason: "pending" });
  });

  it("two connections consume the same approval at the same moment: exactly one wins, one execution row", async () => {
    const { rig, session, runId, approval } = await pausedCreate();
    session.stack.service.decide(approval.id, "approve", "user");
    resumeRunState(session, runId);

    // A second, independent connection to the same file, as a second process or request would be.
    const second = openDatabase({ path: rig.path });
    try {
      migrateDatabase(second);
      const ids = createIdGenerator();
      const audit = createSqliteAuditLog(second, { clock: rig.clock, ids });
      const repositories = createSqliteChatRepositories(second, { clock: rig.clock, ids, audit });
      const otherService = createApprovalService({
        approvals: repositories.approvals,
        tools: { get: (id) => session.registry.get(id) },
        ids,
        clock: rig.clock,
        redact: (text) => text,
      });

      const results = [
        session.stack.service.consumeForExecution(approval.id, call(runId), execution("a")),
        otherService.consumeForExecution(approval.id, call(runId), execution("b")),
      ];

      expect(
        results.filter((result) => result.outcome === "consumed"),
        "boundary broken: two consumers both won the same approval",
      ).toHaveLength(1);
      expect(results.filter((result) => result.outcome === "refused")).toHaveLength(1);
      expect(executionsOf(session, runId)).toHaveLength(1);
    } finally {
      second.close();
    }
  });
});
