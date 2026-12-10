import type { JsonObject, RiskLevel } from "@anton/domain";

/**
 * The approval port (P5-03, ADR-0039). The pipeline pauses a call that policy sent to approval and
 * later consumes the approval for exactly that call. It cannot import `@anton/policy` (ADR-0037),
 * so the composition root implements this over `ApprovalService`. Every hash an approval binds to
 * is computed on the other side of this port, through `hashToolCall`: the pipeline never hashes
 * for an approval.
 *
 * The model can reach none of this: it has no tool, no argument and no event that decides, reads
 * or claims an approval.
 */
export interface ApprovalGateCall {
  readonly runId: string;
  readonly toolId: string;
  /** The PARSED arguments, the value the tool would run on. */
  readonly input: JsonObject;
}

/** What the user is asked. Ids, the server-computed summary and the expiry: never arguments. */
export interface PendingApproval {
  readonly approvalId: string;
  readonly toolId: string;
  readonly risk: RiskLevel;
  /** Untrusted display text derived from model arguments: shown as plain text only. */
  readonly summary: string;
  /** UTC ISO string. */
  readonly expiresAt: string;
}

export type ApprovalRequestResult =
  | { readonly kind: "pending"; readonly approval: PendingApproval }
  /** The call cannot be approved (unknown tool, arguments that cannot be hashed). Fail closed. */
  | { readonly kind: "refused" };

/**
 * Where an approval stands for one exact call, read without changing anything. `approved` is the
 * only value that lets a call go on to the consume step. The model is never told which of the
 * others applied beyond "declined" or "expired".
 */
export type ApprovalStanding = "approved" | "pending" | "declined" | "expired" | "invalid";

export type ApprovalConsumeOutcome =
  | { readonly kind: "consumed"; readonly executionId: string }
  /** A refusal as a value: the call does not run. `standing` is how the model is told. */
  | { readonly kind: "refused"; readonly standing: Exclude<ApprovalStanding, "approved"> }
  /** The idempotency key already had a row: the call was handled before and must not run again. */
  | { readonly kind: "duplicate" };

/** The newest approval of the run for exactly this call, with where it stands. */
export interface ApprovalLookup {
  readonly approval: PendingApproval;
  readonly standing: ApprovalStanding;
}

export interface ApprovalGate {
  /** Creates the pending approval for exactly this call, or returns the open one that covers it. */
  request(call: ApprovalGateCall): ApprovalRequestResult;
  /**
   * Finds the newest approval of this run for exactly this tool and these arguments that has not
   * been consumed, and where it stands. Undefined: none exists (the call is denied, never run).
   * Read-only, except that an overdue approval is marked expired.
   */
  lookup(call: ApprovalGateCall): ApprovalLookup | undefined;
  /**
   * Verifies, then consumes the approval and records the start of the execution in ONE
   * transaction, in place of `ToolExecutionRepository.begin`. Synchronous: it sits inside the
   * final guard's synchronous stretch. Never throws for a refusal. A storage fault propagates and
   * the pipeline fails closed.
   */
  consume(
    approvalId: string,
    call: ApprovalGateCall,
    execution: { readonly id: string; readonly idempotencyKey: string },
  ): ApprovalConsumeOutcome;
}
