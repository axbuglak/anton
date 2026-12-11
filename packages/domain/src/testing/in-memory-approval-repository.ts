import {
  APPROVAL_CHANNELS,
  APPROVAL_DECISION_STATUS,
  isApprovalStatus,
  isOpenApprovalStatus,
  type Approval,
  type ApprovalActor,
  type ApprovalChannel,
  type ApprovalDecision,
  type ApprovalStatus,
} from "../approval.js";
import type {
  ApprovalChangeResult,
  ApprovalConsumeResult,
  ApprovalRepository,
  ConsumeApprovalInput,
  NewApproval,
} from "../approval-repository.js";
import {
  assertApprovalId,
  assertValidLookup,
  assertValidRunId,
  assertValidConsumeInput,
  assertValidDecision,
  assertValidNewApproval,
} from "../approval-validation.js";
import type { ChatRepositoryDeps } from "../repositories.js";
import { RepositoryError } from "../repository-errors.js";
import type { ToolExecutionRepository } from "../tool-execution-repository.js";

export interface ApprovalStoreLookups {
  runExists(runId: string): boolean;
  /** True while the run is paused for a decision (`awaiting_approval`). */
  runAwaitsApproval(runId: string): boolean;
  /** True while the run executes a call it was resumed for (`tool_running`). */
  runIsExecuting(runId: string): boolean;
}

function copy(approval: Approval): Approval {
  return { ...approval, toolPermissions: [...approval.toolPermissions] };
}

function byCreation(first: Approval, second: Approval): number {
  if (first.createdAt !== second.createdAt) return first.createdAt < second.createdAt ? -1 : 1;
  return first.id < second.id ? -1 : 1;
}

/**
 * In-memory test double with the same observable semantics as the SQLite repository. JavaScript
 * runs one operation at a time, so each compare-and-swap here is trivially atomic; the SQLite
 * tests are the ones that prove the race behaviour. Every operation validates first and mutates
 * last, so a thrown error leaves the store untouched.
 */
export function createInMemoryApprovalRepository(
  deps: ChatRepositoryDeps,
  lookups: ApprovalStoreLookups,
  toolExecutions: ToolExecutionRepository,
): ApprovalRepository {
  const approvals = new Map<string, Approval>();
  const nowIso = (): string => deps.clock.now().toISOString();

  function isOverdue(approval: Approval, now: string = nowIso()): boolean {
    return approval.expiresAt <= now;
  }

  function requireApproval(id: string): Approval {
    assertApprovalId(id);
    const approval = approvals.get(id);
    if (approval === undefined) throw new RepositoryError("approval_not_found", id);
    return approval;
  }

  function open(runId: string, toolId: string, argumentsHash: string): Approval | undefined {
    return [...approvals.values()].find(
      (candidate) =>
        candidate.runId === runId &&
        candidate.toolId === toolId &&
        candidate.argumentsHash === argumentsHash &&
        isOpenApprovalStatus(candidate.status),
    );
  }

  function create(input: NewApproval): Approval {
    assertValidNewApproval(input, deps.clock.now().getTime());
    if (!lookups.runExists(input.runId)) throw new RepositoryError("run_not_found", input.runId);
    if (approvals.has(input.id) || open(input.runId, input.toolId, input.argumentsHash)) {
      throw new RepositoryError("duplicate_approval");
    }
    const approval: Approval = {
      id: input.id,
      runId: input.runId,
      toolExecutionId: null,
      toolId: input.toolId,
      toolPermissions: [...input.toolPermissions],
      argumentsHash: input.argumentsHash,
      summary: input.summary,
      status: "pending",
      createdAt: nowIso(),
      expiresAt: input.expiresAt,
      decidedAt: null,
      decidedBy: null,
      decidedChannel: null,
      consumedAt: null,
    };
    approvals.set(approval.id, approval);
    return copy(approval);
  }

  // The compare-and-swap: applies only from one of `from`, otherwise reports what it found.
  function change(
    id: string,
    from: readonly ApprovalStatus[],
    next: (current: Approval) => Approval,
    extraGuard: (current: Approval) => boolean = () => true,
  ): ApprovalChangeResult {
    // `from` and the guard are all decided from one snapshot of the row and the caller's clock.
    const current = requireApproval(id);
    if (!from.includes(current.status) || !extraGuard(current)) {
      return { outcome: "stale", actualStatus: current.status };
    }
    const updated = next(current);
    approvals.set(id, updated);
    return { outcome: "updated", approval: copy(updated) };
  }

  function decide(
    id: string,
    decision: ApprovalDecision,
    actor: ApprovalActor,
    channel?: ApprovalChannel,
  ): ApprovalChangeResult {
    assertValidDecision(decision, actor);
    if (channel !== undefined && !APPROVAL_CHANNELS.includes(channel)) {
      throw new RepositoryError("invalid_approval", id);
    }
    const now = nowIso();
    return change(
      id,
      ["pending"],
      (current) => ({
        ...current,
        status: APPROVAL_DECISION_STATUS[decision],
        decidedAt: now,
        decidedBy: actor,
        decidedChannel: channel ?? null,
      }),
      (current) => !isOverdue(current, now) && lookups.runAwaitsApproval(current.runId),
    );
  }

  function revoke(id: string): ApprovalChangeResult {
    return change(id, ["pending", "approved"], (current) => ({ ...current, status: "revoked" }));
  }

  function expire(id: string): ApprovalChangeResult {
    const now = nowIso();
    return change(
      id,
      ["pending", "approved"],
      (current) => ({ ...current, status: "expired" }),
      (current) => isOverdue(current, now),
    );
  }

  function expireDue(): readonly string[] {
    const now = nowIso();
    const due = [...approvals.values()]
      .filter((approval) => isOpenApprovalStatus(approval.status) && isOverdue(approval, now))
      .map((approval) => approval.id)
      .sort();
    for (const id of due) expire(id);
    return due;
  }

  function consumeAndBeginExecution(input: ConsumeApprovalInput): ApprovalConsumeResult {
    assertValidConsumeInput(input);
    const now = nowIso();
    const current = approvals.get(input.approvalId);
    if (current === undefined) return { outcome: "refused", reason: "not_found" };
    if (current.status !== "approved") {
      return { outcome: "refused", reason: "not_approved", actualStatus: current.status };
    }
    if (isOverdue(current, now)) {
      return { outcome: "refused", reason: "expired", actualStatus: current.status };
    }
    if (current.toolId !== input.toolId || input.execution.toolId !== input.toolId) {
      return { outcome: "refused", reason: "tool_mismatch", actualStatus: current.status };
    }
    if (
      current.argumentsHash !== input.argumentsHash ||
      input.execution.argumentsHash !== input.argumentsHash
    ) {
      return { outcome: "refused", reason: "arguments_mismatch", actualStatus: current.status };
    }
    if (current.runId !== input.execution.runId) {
      return { outcome: "refused", reason: "run_mismatch", actualStatus: current.status };
    }
    if (!lookups.runIsExecuting(current.runId)) {
      return { outcome: "refused", reason: "run_not_active", actualStatus: current.status };
    }
    // `begin` validates before it stores, so when it throws nothing has changed, the approval
    // included. When it succeeds the next lines cannot fail: that is the in-memory atomicity.
    const execution = toolExecutions.begin(input.execution);
    const consumed: Approval = {
      ...current,
      status: "consumed",
      consumedAt: now,
      toolExecutionId: execution.id,
    };
    approvals.set(consumed.id, consumed);
    return { outcome: "consumed", approval: copy(consumed), execution };
  }

  return {
    create,
    get: (id) => {
      assertApprovalId(id);
      const approval = approvals.get(id);
      return approval === undefined ? null : copy(approval);
    },
    findOpen: (runId, toolId, argumentsHash) => {
      assertValidLookup(runId, toolId, argumentsHash);
      const found = open(runId, toolId, argumentsHash);
      return found === undefined ? null : copy(found);
    },
    listByRun: (runId) => {
      assertValidRunId(runId);
      if (!lookups.runExists(runId)) throw new RepositoryError("run_not_found", runId);
      return [...approvals.values()]
        .filter((approval) => approval.runId === runId)
        .sort(byCreation)
        .map(copy);
    },
    listByStatus: (status, limit) => {
      if (!isApprovalStatus(status) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new RepositoryError("invalid_approval");
      }
      return [...approvals.values()]
        .filter((approval) => approval.status === status)
        .sort(byCreation)
        .slice(0, limit)
        .map(copy);
    },
    listOpenByTool: (toolId) => {
      if (typeof toolId !== "string" || !/^[a-z][a-z0-9_.]{0,63}$/.test(toolId)) {
        throw new RepositoryError("invalid_approval");
      }
      return [...approvals.values()]
        .filter(
          (approval) =>
            approval.toolId === toolId &&
            (approval.status === "pending" || approval.status === "approved"),
        )
        .sort(byCreation)
        .map(copy);
    },
    decide,
    revoke,
    expire,
    expireDue,
    consumeAndBeginExecution,
  };
}
