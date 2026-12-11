import type {
  Approval,
  ApprovalActor,
  ApprovalChannel,
  ApprovalDecision,
  ApprovalStatus,
} from "./approval.js";
import type { ToolExecution } from "./tool-execution.js";
import type { NewToolExecution } from "./tool-execution-repository.js";
import type { Permission } from "./tool-policy.js";

export interface NewApproval {
  /** `apr_` plus a ULID. */
  readonly id: string;
  readonly runId: string;
  readonly toolId: string;
  /** Sorted and unique. */
  readonly toolPermissions: readonly Permission[];
  readonly argumentsHash: string;
  readonly summary: string;
  /** Absolute UTC ISO time. Must be after now and within `MAX_APPROVAL_TTL_MS` of it. */
  readonly expiresAt: string;
}

/** A change that did not apply because the approval is not in the status the change needs. */
export type ApprovalChangeResult =
  | { readonly outcome: "updated"; readonly approval: Approval }
  | { readonly outcome: "stale"; readonly actualStatus: ApprovalStatus };

export interface ConsumeApprovalInput {
  readonly approvalId: string;
  /** Repeated from the caller's own facts: the row must match them, not just exist. */
  readonly toolId: string;
  readonly argumentsHash: string;
  /** The execution to start. Its run, tool and hash must equal the approval's. */
  readonly execution: NewToolExecution;
}

export type ApprovalConsumeRefusal =
  | "not_found"
  | "not_approved"
  | "expired"
  | "tool_mismatch"
  | "arguments_mismatch"
  | "run_mismatch"
  | "run_not_active";

export type ApprovalConsumeResult =
  | {
      readonly outcome: "consumed";
      readonly approval: Approval;
      readonly execution: ToolExecution;
    }
  | {
      readonly outcome: "refused";
      readonly reason: ApprovalConsumeRefusal;
      /** The stored status, when the approval exists. */
      readonly actualStatus?: ApprovalStatus;
    };

/**
 * Synchronous like the other repositories. Every status change is a compare-and-swap: it
 * applies only from the status it expects, in one statement, so two racing callers have exactly
 * one winner. The loser gets `stale` as a value. Only `ApprovalService` calls the writers.
 *
 * The repository stamps times from its injected clock. The service must be built with the same
 * clock (the composition root passes one object to both).
 */
export interface ApprovalRepository {
  /**
   * Inserts a `pending` approval. Throws, in this order, `invalid_approval` (malformed fields or
   * an expiry that is not after now or beyond the hard maximum), `run_not_found`, then
   * `duplicate_approval` when the id exists or another open approval already covers the same
   * run, tool and hash.
   */
  create(input: NewApproval): Approval;
  get(id: string): Approval | null;
  /** The open (`pending` or `approved`) approval for exactly this call, if any. */
  findOpen(runId: string, toolId: string, argumentsHash: string): Approval | null;
  /** `createdAt` ASC, then `id` ASC. Throws `run_not_found`. */
  listByRun(runId: string): readonly Approval[];
  /**
   * Approvals in one status, `createdAt` ASC then `id` ASC, at most `limit` (1..200). Read-only,
   * for the approval list (P5-04). The status is stored, so an overdue `pending` row is still
   * listed as pending until the sweep expires it: the caller compares `expiresAt` itself.
   */
  listByStatus(status: ApprovalStatus, limit: number): readonly Approval[];
  /**
   * Every open (`pending` or `approved`) approval for one tool id, oldest first, no row limit.
   * Used to revoke the approvals of a tool whose definition may have changed (ADR-0045). Throws
   * `invalid_approval` for a malformed tool id.
   */
  listOpenByTool(toolId: string): readonly Approval[];
  /**
   * Compare-and-swap from `pending` to `approved` or `rejected`, only while it has not expired
   * and only while the run is `awaiting_approval` (P5-03, ADR-0039).
   * Throws `approval_not_found` or `invalid_approval` (an actor or decision outside the closed
   * lists). A decision on an expired, already decided, or not-paused-run approval is `stale`: for a
   * pending approval that is overdue (or whose run ended) `actualStatus` is still `pending`, and
   * the caller must NOT read that as "can still be decided".
   */
  decide(
    id: string,
    decision: ApprovalDecision,
    actor: ApprovalActor,
    /** Where the user decided, kept for the audit trail. Absent: unknown (an old caller). */
    channel?: ApprovalChannel,
  ): ApprovalChangeResult;
  /** Compare-and-swap from `pending` or `approved` to `revoked`. Throws `approval_not_found`. */
  revoke(id: string): ApprovalChangeResult;
  /**
   * Compare-and-swap from `pending` or `approved` to `expired`, only when its time has passed.
   * Throws `approval_not_found`.
   */
  expire(id: string): ApprovalChangeResult;
  /** Moves every open approval whose time has passed to `expired`. Returns the ids, sorted. */
  expireDue(): readonly string[];
  /**
   * Consumes an approved approval and records the start of its execution in ONE transaction:
   * either both happen or neither does, so a crash cannot leave a consumed approval without an
   * execution row, or a running execution whose approval is still usable. Refuses (as a value)
   * unless the run is `tool_running` (the resumed run: resume moves it there from `awaiting_approval`
   * in one compare-and-swap before the call is executed, which is what makes a double resume safe) and
   * the approval is `approved`, not expired, and matches the given tool, hash and run. Reads the
   * clock once. Must NOT be called inside a caller's transaction (it opens its own and nesting is
   * refused).
   * Errors from the execution insert (`duplicate_tool_execution`, `invalid_tool_execution`,
   * `run_not_found`) propagate and leave the approval untouched.
   */
  consumeAndBeginExecution(input: ConsumeApprovalInput): ApprovalConsumeResult;
}
