import {
  APPROVAL_STATUSES,
  APPROVAL_TRANSITIONS,
  MAX_APPROVAL_SUMMARY_CHARS,
  MAX_APPROVAL_TTL_MS,
  RepositoryError,
  type Approval,
  type ApprovalChangeResult,
  type ApprovalConsumeResult,
  type ApprovalStatus,
  type ChatRepositories,
  type ChatRepositoryDeps,
  type NewApproval,
  type RepositoryErrorCode,
  type Run,
} from "@anton/domain";
import { describe, expect, it } from "vitest";
import { createTestClock, createTestIds, type TestClock } from "./chat-repository-contract.js";

export const APPROVAL_HASH = "a".repeat(64);
export const APPROVAL_OTHER_HASH = "0123456789abcdef".repeat(4);
const TOOL_ID = "notes.create";
const TEN_MINUTES_MS = 10 * 60 * 1000;
const SUMMARY = "Create note (notes.create, medium risk); Folder: Anton/Inbox";
const SECRET = "SECRET-approval-marker-must-not-leak";

interface Fixture {
  readonly repos: ChatRepositories;
  readonly clock: TestClock;
}

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectCode(action: () => unknown, code: RepositoryErrorCode): void {
  const error = errorOf(action);
  expect(error).toBeInstanceOf(RepositoryError);
  expect(error).toMatchObject({ code });
}

function updated(result: ApprovalChangeResult): Approval {
  expect(result.outcome).toBe("updated");
  if (result.outcome !== "updated") throw new Error("unreachable: asserted above");
  return result.approval;
}

function consumed(
  result: ApprovalConsumeResult,
): Extract<ApprovalConsumeResult, { outcome: "consumed" }> {
  expect(result.outcome).toBe("consumed");
  if (result.outcome !== "consumed") throw new Error("unreachable: asserted above");
  return result;
}

/**
 * The behavioral contract of the approval repository. Every implementation (SQLite, in-memory)
 * must pass the same cases.
 */
export function runApprovalRepositoryContract(
  name: string,
  makeRepositories: (deps: ChatRepositoryDeps) => ChatRepositories,
): void {
  function setup(): Fixture {
    const clock = createTestClock();
    return { repos: makeRepositories({ clock, ids: createTestIds() }), clock };
  }

  let counter = 0;
  function nextNumber(): string {
    counter += 1;
    return String(counter).padStart(6, "0");
  }

  /** Moves a run along legal edges, like the loop does. */
  function moveRun(fixture: Fixture, run: Run, path: readonly Run["status"][]): void {
    let expected = fixture.repos.runs.get(run.id)?.status ?? run.status;
    for (const next of path) {
      fixture.repos.runs.transition(run.id, { expected, next, reason: "request_sent" });
      expected = next;
    }
  }

  /** A run paused for approval: the only status a decision is accepted in (ADR-0039). */
  function createRun(fixture: Fixture): Run {
    const conversation = fixture.repos.conversations.create({});
    const run = fixture.repos.runs.create({
      id: `run_${nextNumber()}`,
      conversationId: conversation.id,
      providerId: "fake",
      modelId: null,
    });
    moveRun(fixture, run, [
      "context_building",
      "model_running",
      "tool_policy_check",
      "awaiting_approval",
    ]);
    return run;
  }

  function expiresIn(fixture: Fixture, milliseconds = TEN_MINUTES_MS): string {
    return new Date(fixture.clock.now().getTime() + milliseconds).toISOString();
  }

  function newApproval(
    fixture: Fixture,
    run: Run,
    overrides: Partial<NewApproval> = {},
  ): NewApproval {
    return {
      id: `apr_${nextNumber()}`,
      runId: run.id,
      toolId: TOOL_ID,
      toolPermissions: ["files.write"],
      argumentsHash: APPROVAL_HASH,
      summary: SUMMARY,
      expiresAt: expiresIn(fixture),
      ...overrides,
    };
  }

  function approved(fixture: Fixture, run: Run, overrides: Partial<NewApproval> = {}): Approval {
    const created = fixture.repos.approvals.create(newApproval(fixture, run, overrides));
    const decided = updated(fixture.repos.approvals.decide(created.id, "approve", "user"));
    // Resume: the run leaves the pause before the approval can be consumed (ADR-0039).
    moveRun(fixture, run, ["tool_running"]);
    return decided;
  }

  function consumeInput(approval: Approval, executionNumber = nextNumber()) {
    return {
      approvalId: approval.id,
      toolId: approval.toolId,
      argumentsHash: approval.argumentsHash,
      execution: {
        id: `exec_${executionNumber}`,
        runId: approval.runId,
        idempotencyKey: `${approval.runId}:${executionNumber}`,
        toolId: approval.toolId,
        argumentsHash: approval.argumentsHash,
      },
    };
  }

  describe(`approval repository contract (${name})`, () => {
    describe("create and read", () => {
      it("stores a pending approval with the given fields and no decision", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const input = newApproval(fixture, run);

        const created = fixture.repos.approvals.create(input);

        expect(created).toEqual({
          id: input.id,
          runId: run.id,
          toolExecutionId: null,
          toolId: TOOL_ID,
          toolPermissions: ["files.write"],
          argumentsHash: APPROVAL_HASH,
          summary: SUMMARY,
          status: "pending",
          createdAt: fixture.clock.now().toISOString(),
          expiresAt: input.expiresAt,
          decidedAt: null,
          decidedBy: null,
          decidedChannel: null,
          consumedAt: null,
        });
        expect(fixture.repos.approvals.get(input.id)).toEqual(created);
      });

      it("lists by status, oldest first and bounded, and refuses a bad status or limit", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = fixture.repos.approvals.create(newApproval(fixture, run));
        expect(fixture.repos.approvals.listByStatus("pending", 10).map((a) => a.id)).toEqual([
          first.id,
        ]);
        expect(fixture.repos.approvals.listByStatus("rejected", 10)).toEqual([]);
        expect(fixture.repos.approvals.listByStatus("pending", 1)).toHaveLength(1);
        expect(() => fixture.repos.approvals.listByStatus("pending", 0)).toThrow();
        expect(() => fixture.repos.approvals.listByStatus("pending", 201)).toThrow();
        expect(() => fixture.repos.approvals.listByStatus("bogus" as "pending", 5)).toThrow();
      });

      it("lists every open approval of one tool, with no row limit", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = fixture.repos.approvals.create(newApproval(fixture, run));
        const rejected = fixture.repos.approvals.create(
          newApproval(fixture, run, { argumentsHash: "b".repeat(64) }),
        );
        fixture.repos.approvals.revoke(rejected.id);
        const open = fixture.repos.approvals.listOpenByTool(first.toolId);
        expect(open.map((a) => a.id)).toEqual([first.id]);
        expect(fixture.repos.approvals.listOpenByTool("other.tool")).toEqual([]);
        expectCode(() => fixture.repos.approvals.listOpenByTool("Bad Id"), "invalid_approval");
      });

      it("stores an empty permission list", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(
          newApproval(fixture, run, { toolPermissions: [] }),
        );
        expect(created.toolPermissions).toEqual([]);
      });

      it("returns null for an unknown id and refuses a malformed one", () => {
        const fixture = setup();
        expect(fixture.repos.approvals.get("apr_missing")).toBeNull();
        expectCode(() => fixture.repos.approvals.get("exec_1"), "invalid_approval");
        expectCode(() => fixture.repos.approvals.get(`apr_${SECRET}\n`), "invalid_approval");
      });

      it("checks in order: invalid_approval, run_not_found, duplicate_approval", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const input = newApproval(fixture, run);

        expectCode(
          () => fixture.repos.approvals.create({ ...input, runId: "run_nope", summary: "" }),
          "invalid_approval",
        );
        expectCode(
          () => fixture.repos.approvals.create({ ...input, runId: "run_nope" }),
          "run_not_found",
        );
        fixture.repos.approvals.create(input);
        expectCode(() => fixture.repos.approvals.create(input), "duplicate_approval");
      });

      it("allows only one open approval per run, tool and hash", () => {
        const fixture = setup();
        const run = createRun(fixture);
        fixture.repos.approvals.create(newApproval(fixture, run));

        expectCode(
          () => fixture.repos.approvals.create(newApproval(fixture, run)),
          "duplicate_approval",
        );
        // A different hash, tool or run is a different call.
        fixture.repos.approvals.create(
          newApproval(fixture, run, { argumentsHash: APPROVAL_OTHER_HASH }),
        );
        fixture.repos.approvals.create(newApproval(fixture, run, { toolId: "notes.other" }));
        fixture.repos.approvals.create(newApproval(fixture, createRun(fixture)));
      });

      it("allows a new approval once the earlier one is final", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = fixture.repos.approvals.create(newApproval(fixture, run));
        updated(fixture.repos.approvals.decide(first.id, "reject", "user"));

        const second = fixture.repos.approvals.create(newApproval(fixture, run));

        expect(second.status).toBe("pending");
      });

      it.each([
        ["an empty summary", { summary: "" }],
        ["a summary over the cap", { summary: "x".repeat(MAX_APPROVAL_SUMMARY_CHARS + 1) }],
        ["a summary with a control character", { summary: "a\nb" }],
        ["a summary with a bidi override", { summary: "a‮b" }],
        ["a summary with surrounding space", { summary: " a " }],
        ["an uppercase hash", { argumentsHash: "A".repeat(64) }],
        ["a short hash", { argumentsHash: "a".repeat(63) }],
        ["a tool ID with a line feed", { toolId: "a\nb" }],
        ["an unknown permission", { toolPermissions: ["files.everything"] as never }],
        ["unsorted permissions", { toolPermissions: ["files.write", "files.read"] }],
        ["duplicate permissions", { toolPermissions: ["files.write", "files.write"] }],
        ["a bad id", { id: "approval_1" }],
        ["a bad run id", { runId: "conv_1" }],
        ["an expiry text that is not canonical", { expiresAt: "2026-01-01" }],
      ] as const)("refuses %s", (_label, overrides) => {
        const fixture = setup();
        const run = createRun(fixture);
        expectCode(
          () => fixture.repos.approvals.create(newApproval(fixture, run, overrides)),
          "invalid_approval",
        );
      });

      it("refuses an expiry that is not in the future or is beyond the hard maximum", () => {
        const fixture = setup();
        const run = createRun(fixture);
        for (const expiresAt of [
          fixture.clock.now().toISOString(),
          expiresIn(fixture, -1000),
          expiresIn(fixture, MAX_APPROVAL_TTL_MS + 1),
        ]) {
          expectCode(
            () => fixture.repos.approvals.create(newApproval(fixture, run, { expiresAt })),
            "invalid_approval",
          );
        }
        fixture.repos.approvals.create(
          newApproval(fixture, run, { expiresAt: expiresIn(fixture, MAX_APPROVAL_TTL_MS) }),
        );
      });

      it("lists a run's approvals in creation order and throws for an unknown run", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = fixture.repos.approvals.create(newApproval(fixture, run));
        fixture.clock.tick();
        const second = fixture.repos.approvals.create(
          newApproval(fixture, run, { argumentsHash: APPROVAL_OTHER_HASH }),
        );

        expect(fixture.repos.approvals.listByRun(run.id).map((a) => a.id)).toEqual([
          first.id,
          second.id,
        ]);
        expectCode(() => fixture.repos.approvals.listByRun("run_nope"), "run_not_found");
      });

      it("finds the open approval for an exact call only", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));

        expect(fixture.repos.approvals.findOpen(run.id, TOOL_ID, APPROVAL_HASH)?.id).toBe(
          created.id,
        );
        expect(fixture.repos.approvals.findOpen(run.id, TOOL_ID, APPROVAL_OTHER_HASH)).toBeNull();
        expect(fixture.repos.approvals.findOpen(run.id, "notes.other", APPROVAL_HASH)).toBeNull();
        updated(fixture.repos.approvals.decide(created.id, "reject", "user"));
        expect(fixture.repos.approvals.findOpen(run.id, TOOL_ID, APPROVAL_HASH)).toBeNull();
      });
    });

    describe("decide", () => {
      it("a second decision with another channel changes nothing and keeps the first channel", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        updated(fixture.repos.approvals.decide(created.id, "approve", "user", "web"));

        const second = fixture.repos.approvals.decide(created.id, "reject", "user", "telegram");

        expect(second).toMatchObject({ outcome: "stale", actualStatus: "approved" });
        expect(fixture.repos.approvals.get(created.id)).toMatchObject({
          status: "approved",
          decidedChannel: "web",
        });
      });

      it("records the channel the user decided on, and refuses one outside the closed list", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        expect(() =>
          fixture.repos.approvals.decide(created.id, "approve", "user", "sms" as never),
        ).toThrow();
        const result = updated(
          fixture.repos.approvals.decide(created.id, "approve", "user", "telegram"),
        );
        expect(result).toMatchObject({ decidedBy: "user", decidedChannel: "telegram" });
        expect(fixture.repos.approvals.get(created.id)?.decidedChannel).toBe("telegram");
      });

      it("approves a pending approval and records when and by whom", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        fixture.clock.tick(5000);

        const result = updated(fixture.repos.approvals.decide(created.id, "approve", "user"));
        expect(result.decidedChannel).toBeNull();

        expect(result).toMatchObject({
          status: "approved",
          decidedBy: "user",
          decidedAt: fixture.clock.now().toISOString(),
          consumedAt: null,
        });
      });

      it("rejects a pending approval", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));

        expect(updated(fixture.repos.approvals.decide(created.id, "reject", "user")).status).toBe(
          "rejected",
        );
      });

      it("a second decision is stale and changes nothing (double approve, approve then reject)", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        updated(fixture.repos.approvals.decide(created.id, "approve", "user"));
        const before = fixture.repos.approvals.get(created.id);

        expect(fixture.repos.approvals.decide(created.id, "approve", "user")).toEqual({
          outcome: "stale",
          actualStatus: "approved",
        });
        expect(fixture.repos.approvals.decide(created.id, "reject", "user")).toEqual({
          outcome: "stale",
          actualStatus: "approved",
        });
        expect(fixture.repos.approvals.get(created.id)).toEqual(before);
      });

      it("refuses to decide an expired approval, even before expireDue ran", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        fixture.clock.tick(TEN_MINUTES_MS);

        expect(fixture.repos.approvals.decide(created.id, "approve", "user")).toEqual({
          outcome: "stale",
          actualStatus: "pending",
        });
        expect(fixture.repos.approvals.get(created.id)?.status).toBe("pending");
      });

      it("refuses a decision outside the closed lists", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));

        expectCode(
          () => fixture.repos.approvals.decide(created.id, "approve_all" as never, "user"),
          "invalid_approval",
        );
        expectCode(
          () => fixture.repos.approvals.decide(created.id, "approve", "model" as never),
          "invalid_approval",
        );
        expect(fixture.repos.approvals.get(created.id)?.status).toBe("pending");
      });

      it("throws approval_not_found for an unknown id", () => {
        const fixture = setup();
        expectCode(
          () => fixture.repos.approvals.decide("apr_missing", "approve", "user"),
          "approval_not_found",
        );
      });
    });

    describe("revoke and expire", () => {
      it("revokes a pending and an approved approval, once", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const pending = fixture.repos.approvals.create(newApproval(fixture, run));
        const second = approved(fixture, run, { argumentsHash: APPROVAL_OTHER_HASH });

        expect(updated(fixture.repos.approvals.revoke(pending.id)).status).toBe("revoked");
        expect(updated(fixture.repos.approvals.revoke(second.id))).toMatchObject({
          status: "revoked",
          decidedBy: "user",
        });
        expect(fixture.repos.approvals.revoke(pending.id)).toEqual({
          outcome: "stale",
          actualStatus: "revoked",
        });
      });

      it("a revoked approval can no longer be decided or consumed", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        updated(fixture.repos.approvals.revoke(approval.id));

        expect(fixture.repos.approvals.decide(approval.id, "approve", "user").outcome).toBe(
          "stale",
        );
        expect(
          fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)),
        ).toMatchObject({ outcome: "refused", reason: "not_approved", actualStatus: "revoked" });
      });

      it("expire applies only when the time has passed", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));

        expect(fixture.repos.approvals.expire(created.id)).toEqual({
          outcome: "stale",
          actualStatus: "pending",
        });
        fixture.clock.tick(TEN_MINUTES_MS);
        expect(updated(fixture.repos.approvals.expire(created.id)).status).toBe("expired");
      });

      it("expireDue expires every overdue open approval and returns their ids, sorted", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const shortLived = fixture.repos.approvals.create(
          newApproval(fixture, run, { expiresAt: expiresIn(fixture, 1000) }),
        );
        const longLived = fixture.repos.approvals.create(
          newApproval(fixture, run, {
            argumentsHash: APPROVAL_OTHER_HASH,
            expiresAt: expiresIn(fixture, TEN_MINUTES_MS),
          }),
        );
        const decided = approved(fixture, run, {
          argumentsHash: "b".repeat(64),
          expiresAt: expiresIn(fixture, 2000),
        });
        fixture.clock.tick(5000);

        expect(fixture.repos.approvals.expireDue()).toEqual([decided.id, shortLived.id].sort());
        expect(fixture.repos.approvals.get(longLived.id)?.status).toBe("pending");
        expect(fixture.repos.approvals.expireDue()).toEqual([]);
        expect(fixture.repos.approvals.get(decided.id)?.status).toBe("expired");
      });

      it("never moves a final approval", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const rejected = fixture.repos.approvals.create(newApproval(fixture, run));
        updated(fixture.repos.approvals.decide(rejected.id, "reject", "user"));
        fixture.clock.tick(TEN_MINUTES_MS * 2);

        expect(fixture.repos.approvals.expireDue()).toEqual([]);
        expect(fixture.repos.approvals.revoke(rejected.id).outcome).toBe("stale");
        expect(fixture.repos.approvals.expire(rejected.id).outcome).toBe("stale");
        expect(fixture.repos.approvals.get(rejected.id)?.status).toBe("rejected");
      });
    });

    describe("consumeAndBeginExecution", () => {
      it("consumes an approved approval and starts the execution together", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        fixture.clock.tick(1000);

        const result = consumed(
          fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)),
        );

        expect(result.approval).toMatchObject({
          status: "consumed",
          consumedAt: fixture.clock.now().toISOString(),
          toolExecutionId: result.execution.id,
        });
        expect(result.execution).toMatchObject({
          status: "running",
          runId: run.id,
          toolId: TOOL_ID,
          argumentsHash: APPROVAL_HASH,
        });
        expect(fixture.repos.toolExecutions.get(result.execution.id)?.status).toBe("running");
        expect(fixture.repos.approvals.get(approval.id)).toEqual(result.approval);
      });

      it("authorizes exactly one execution: a replay is refused and writes nothing", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        consumed(fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)));

        const replay = fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval));

        expect(replay).toEqual({
          outcome: "refused",
          reason: "not_approved",
          actualStatus: "consumed",
        });
        expect(fixture.repos.toolExecutions.listByRun(run.id)).toHaveLength(1);
      });

      it.each([
        [
          "pending",
          (fixture: Fixture, run: Run) => fixture.repos.approvals.create(newApproval(fixture, run)),
          "pending",
        ],
        [
          "rejected",
          (fixture: Fixture, run: Run) => {
            const created = fixture.repos.approvals.create(newApproval(fixture, run));
            return updated(fixture.repos.approvals.decide(created.id, "reject", "user"));
          },
          "rejected",
        ],
      ] as const)("refuses a %s approval", (_label, make, status) => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = make(fixture, run);

        expect(
          fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)),
        ).toMatchObject({ outcome: "refused", reason: "not_approved", actualStatus: status });
        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([]);
      });

      it("refuses an expired approval even though expireDue has not run", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        fixture.clock.tick(TEN_MINUTES_MS);

        expect(
          fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)),
        ).toMatchObject({ outcome: "refused", reason: "expired" });
        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([]);
        expect(fixture.repos.approvals.get(approval.id)?.status).toBe("approved");
      });

      it("refuses a different tool, hash or run, and leaves the approval usable", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        const base = consumeInput(approval);

        expect(
          fixture.repos.approvals.consumeAndBeginExecution({ ...base, toolId: "notes.other" }),
        ).toMatchObject({ reason: "tool_mismatch" });
        expect(
          fixture.repos.approvals.consumeAndBeginExecution({
            ...base,
            argumentsHash: APPROVAL_OTHER_HASH,
          }),
        ).toMatchObject({ reason: "arguments_mismatch" });
        expect(
          fixture.repos.approvals.consumeAndBeginExecution({
            ...base,
            execution: { ...base.execution, argumentsHash: APPROVAL_OTHER_HASH },
          }),
        ).toMatchObject({ reason: "arguments_mismatch" });
        expect(
          fixture.repos.approvals.consumeAndBeginExecution({
            ...base,
            execution: { ...base.execution, toolId: "notes.other" },
          }),
        ).toMatchObject({ reason: "tool_mismatch" });
        const otherRun = createRun(fixture);
        expect(
          fixture.repos.approvals.consumeAndBeginExecution({
            ...base,
            execution: { ...base.execution, runId: otherRun.id },
          }),
        ).toMatchObject({ reason: "run_mismatch" });

        expect(fixture.repos.approvals.get(approval.id)?.status).toBe("approved");
        consumed(fixture.repos.approvals.consumeAndBeginExecution(base));
      });

      it("reports an unknown approval as a refusal", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);

        expect(
          fixture.repos.approvals.consumeAndBeginExecution({
            ...consumeInput(approval),
            approvalId: "apr_missing",
          }),
        ).toEqual({ outcome: "refused", reason: "not_found" });
      });

      it("is atomic: a failing execution insert leaves the approval approved", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        // Take the idempotency key first, so `begin` fails after the approval check passed.
        const taken = consumeInput(approval, "000900");
        fixture.repos.toolExecutions.begin({
          id: "exec_000901",
          runId: run.id,
          idempotencyKey: taken.execution.idempotencyKey,
          toolId: TOOL_ID,
          argumentsHash: APPROVAL_HASH,
        });

        expectCode(
          () => fixture.repos.approvals.consumeAndBeginExecution(taken),
          "duplicate_tool_execution",
        );

        expect(fixture.repos.approvals.get(approval.id)).toMatchObject({
          status: "approved",
          consumedAt: null,
          toolExecutionId: null,
        });
        // And the approval is still usable with a fresh key.
        consumed(fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)));
      });

      it("refuses malformed input before touching anything", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        const base = consumeInput(approval);

        expectCode(
          () => fixture.repos.approvals.consumeAndBeginExecution({ ...base, approvalId: "x" }),
          "invalid_approval",
        );
        expectCode(
          () =>
            fixture.repos.approvals.consumeAndBeginExecution({
              ...base,
              argumentsHash: "NOT-A-HASH",
            }),
          "invalid_approval",
        );
        expect(fixture.repos.approvals.get(approval.id)?.status).toBe("approved");
      });
    });

    describe("run state", () => {
      function finishRun(fixture: Fixture, run: Run): void {
        fixture.repos.runs.transition(run.id, {
          expected: fixture.repos.runs.get(run.id)?.status ?? "received",
          next: "cancelled",
          reason: "user_cancel",
        });
      }

      it("cannot decide an approval whose run has ended", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        finishRun(fixture, run);

        expect(fixture.repos.approvals.decide(created.id, "approve", "user")).toEqual({
          outcome: "stale",
          actualStatus: "pending",
        });
      });

      it("cannot consume an approved approval whose run has ended", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        finishRun(fixture, run);

        expect(
          fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)),
        ).toMatchObject({ outcome: "refused", reason: "run_not_active" });
        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([]);
      });

      it("cannot decide while the run is not paused for approval", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        moveRun(fixture, run, ["tool_running"]);

        expect(fixture.repos.approvals.decide(created.id, "approve", "user")).toEqual({
          outcome: "stale",
          actualStatus: "pending",
        });
      });

      it("cannot consume while the run is still paused (it was not resumed)", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const created = fixture.repos.approvals.create(newApproval(fixture, run));
        updated(fixture.repos.approvals.decide(created.id, "approve", "user"));

        expect(
          fixture.repos.approvals.consumeAndBeginExecution(consumeInput(created)),
        ).toMatchObject({ outcome: "refused", reason: "run_not_active" });
        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([]);
      });

      it("can still revoke after the run ended", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        finishRun(fixture, run);

        expect(updated(fixture.repos.approvals.revoke(approval.id)).status).toBe("revoked");
      });
    });

    describe("every transition of the table (table and storage cannot drift)", () => {
      const NEXT_STEPS: Record<ApprovalStatus, (fixture: Fixture, run: Run) => Approval> = {
        pending: (fixture, run) => fixture.repos.approvals.create(newApproval(fixture, run)),
        approved: (fixture, run) => approved(fixture, run),
        rejected: () => {
          throw new Error("unused");
        },
        expired: () => {
          throw new Error("unused");
        },
        revoked: () => {
          throw new Error("unused");
        },
        consumed: () => {
          throw new Error("unused");
        },
      };

      // Drives the public writers to reach each status, then checks what each can still do.
      function reach(fixture: Fixture, run: Run, status: ApprovalStatus): Approval {
        const hashes = { rejected: "1", expired: "2", revoked: "3", consumed: "4" } as const;
        const overrides = (key: keyof typeof hashes): Partial<NewApproval> => ({
          argumentsHash: hashes[key].repeat(64),
        });
        switch (status) {
          case "pending":
          case "approved":
            return NEXT_STEPS[status](fixture, run);
          case "rejected": {
            const created = fixture.repos.approvals.create(
              newApproval(fixture, run, overrides("rejected")),
            );
            return updated(fixture.repos.approvals.decide(created.id, "reject", "user"));
          }
          case "expired": {
            const created = fixture.repos.approvals.create(
              newApproval(fixture, run, {
                ...overrides("expired"),
                expiresAt: expiresIn(fixture, 1000),
              }),
            );
            fixture.clock.tick(2000);
            return updated(fixture.repos.approvals.expire(created.id));
          }
          case "revoked": {
            const created = approved(fixture, run, overrides("revoked"));
            return updated(fixture.repos.approvals.revoke(created.id));
          }
          case "consumed": {
            const created = approved(fixture, run, overrides("consumed"));
            return consumed(fixture.repos.approvals.consumeAndBeginExecution(consumeInput(created)))
              .approval;
          }
        }
      }

      const WRITERS = {
        approved: (f: Fixture, a: Approval) => f.repos.approvals.decide(a.id, "approve", "user"),
        rejected: (f: Fixture, a: Approval) => f.repos.approvals.decide(a.id, "reject", "user"),
        expired: (f: Fixture, a: Approval) => {
          f.clock.tick(TEN_MINUTES_MS * 2);
          return f.repos.approvals.expire(a.id);
        },
        revoked: (f: Fixture, a: Approval) => f.repos.approvals.revoke(a.id),
        consumed: (f: Fixture, a: Approval) => {
          const result = f.repos.approvals.consumeAndBeginExecution(consumeInput(a));
          return result.outcome === "consumed"
            ? ({ outcome: "updated", approval: result.approval } as const)
            : ({ outcome: "stale", actualStatus: a.status } as const);
        },
      } as const;

      const PAIRS = APPROVAL_STATUSES.flatMap((from) =>
        (Object.keys(WRITERS) as (keyof typeof WRITERS)[]).map((to) => ({ from, to })),
      );

      it.each(PAIRS)("$from -> $to behaves as the table says", ({ from, to }) => {
        const fixture = setup();
        const run = createRun(fixture);
        const start = reach(fixture, run, from);

        const result = WRITERS[to](fixture, start);

        const legal = APPROVAL_TRANSITIONS[from].includes(to);
        expect(result.outcome).toBe(legal ? "updated" : "stale");
        const stored = fixture.repos.approvals.get(start.id)?.status;
        expect(stored).toBe(legal ? to : from);
      });
    });

    describe("lookups validate their input", () => {
      it("refuses malformed ids for findOpen and listByRun", () => {
        const fixture = setup();
        expectCode(
          () => fixture.repos.approvals.findOpen("x", TOOL_ID, APPROVAL_HASH),
          "invalid_approval",
        );
        expectCode(
          () => fixture.repos.approvals.findOpen("run_000001", "BAD ID", APPROVAL_HASH),
          "invalid_approval",
        );
        expectCode(
          () => fixture.repos.approvals.findOpen("run_000001", TOOL_ID, "nope"),
          "invalid_approval",
        );
        expectCode(() => fixture.repos.approvals.listByRun("x"), "invalid_approval");
      });
    });

    describe("one clock read per operation", () => {
      it("a clock that moves on every read cannot turn a refusal into an error", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run, { expiresAt: expiresIn(fixture, 1000) });
        // Every `now()` from here on is 10 s later than the one before.
        const realNow = fixture.clock.now.bind(fixture.clock);
        let offset = 0;
        (fixture.clock as { now: () => Date }).now = () => {
          offset += 10_000;
          return new Date(realNow().getTime() + offset);
        };

        const result = fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval));

        expect(result).toMatchObject({ outcome: "refused", reason: "expired" });
      });
    });

    describe("what is stored", () => {
      it("only ever holds one of the listed statuses", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const approval = approved(fixture, run);
        const statuses: ApprovalStatus[] = [approval.status];
        consumed(fixture.repos.approvals.consumeAndBeginExecution(consumeInput(approval)));
        statuses.push(fixture.repos.approvals.get(approval.id)?.status ?? "pending");
        for (const status of statuses) expect(APPROVAL_STATUSES).toContain(status);
      });
    });
  });
}
