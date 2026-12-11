/**
 * Approval records (spec 9.5, 12.2, ADR-0038). An approval authorizes exactly one tool call with
 * exact arguments, once, before it expires. The record holds IDs, a hash, a server-computed
 * summary and statuses only: never arguments, note text or memory text (CLAUDE.md).
 */

import type { Permission } from "./tool-policy.js";

/** Closed: the SQL CHECK repeats this list and a test links the two. */
export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "revoked",
  "consumed",
] as const;

export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** What a decision says. The status it leads to is `APPROVAL_DECISION_STATUS`. */
export const APPROVAL_DECISIONS = ["approve", "reject"] as const;

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const APPROVAL_DECISION_STATUS: Record<ApprovalDecision, "approved" | "rejected"> = {
  approve: "approved",
  reject: "rejected",
};

/**
 * Who may decide. Closed, and supplied by the server from the session, never by the model or
 * by a request body. One value today (a single-user assistant); a client or device identity
 * would be added here and in the migration's CHECK.
 */
/** Where the user decided (P7-07, ADR-0057). Audited only: the actor stays the fixed `user`. */
export const APPROVAL_CHANNELS = ["web", "telegram"] as const;
export type ApprovalChannel = (typeof APPROVAL_CHANNELS)[number];

export const APPROVAL_ACTORS = ["user"] as const;

export type ApprovalActor = (typeof APPROVAL_ACTORS)[number];

/**
 * Allowed status changes. Everything not listed is final: `rejected`, `expired`, `revoked`
 * and `consumed` have no way out, so an approval can never be reopened.
 */
export const APPROVAL_TRANSITIONS: Readonly<Record<ApprovalStatus, readonly ApprovalStatus[]>> = {
  pending: ["approved", "rejected", "expired", "revoked"],
  approved: ["consumed", "expired", "revoked"],
  rejected: [],
  expired: [],
  revoked: [],
  consumed: [],
};

/** Statuses an approval can still leave. The partial indexes in migration 0008 use this list. */
export const OPEN_APPROVAL_STATUSES = [
  "pending",
  "approved",
] as const satisfies readonly ApprovalStatus[];

export function isApprovalStatus(value: unknown): value is ApprovalStatus {
  return APPROVAL_STATUSES.includes(value as ApprovalStatus);
}

export function isApprovalActor(value: unknown): value is ApprovalActor {
  return APPROVAL_ACTORS.includes(value as ApprovalActor);
}

export function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return APPROVAL_DECISIONS.includes(value as ApprovalDecision);
}

export function isAllowedApprovalTransition(from: ApprovalStatus, to: ApprovalStatus): boolean {
  return APPROVAL_TRANSITIONS[from].includes(to);
}

export function isOpenApprovalStatus(status: ApprovalStatus): boolean {
  return APPROVAL_TRANSITIONS[status].length > 0;
}

export class IllegalApprovalTransitionError extends Error {
  readonly from: ApprovalStatus;
  readonly to: ApprovalStatus;

  constructor(from: ApprovalStatus, to: ApprovalStatus) {
    super(`Approval status cannot change from ${from} to ${to}.`);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.from = from;
    this.to = to;
  }
}

export function assertApprovalTransition(from: ApprovalStatus, to: ApprovalStatus): void {
  if (!isAllowedApprovalTransition(from, to)) {
    throw new IllegalApprovalTransitionError(from, to);
  }
}

/** Longest summary a row stores, in UTF-16 code units. The table repeats it. */
export const MAX_APPROVAL_SUMMARY_CHARS = 300;
/** Default and hard maximum lifetime of one approval. The repository enforces the hard maximum. */
export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const MAX_APPROVAL_TTL_MS = 60 * 60 * 1000;

export interface Approval {
  readonly id: string;
  readonly runId: string;
  /**
   * The execution this approval started. Null until the approval is consumed: the call is not
   * running while it waits for a decision, so there is no row to point at (ADR-0038).
   */
  readonly toolExecutionId: string | null;
  readonly toolId: string;
  /** The tool's declared permissions when the approval was requested, sorted and unique. */
  readonly toolPermissions: readonly Permission[];
  /** Lowercase hex SHA-256 over the tool ID and the canonical arguments. */
  readonly argumentsHash: string;
  /** Server-computed from tool metadata and declared fields. Never model prose, never full arguments. */
  readonly summary: string;
  readonly status: ApprovalStatus;
  /** UTC ISO strings below. */
  readonly createdAt: string;
  readonly expiresAt: string;
  /** Set by the decision. A revoked or expired approval keeps it when it had been decided. */
  readonly decidedAt: string | null;
  readonly decidedBy: ApprovalActor | null;
  /** Where it was decided (audit only). Null for a row decided before P7-07 or by a caller that did not say. */
  readonly decidedChannel: ApprovalChannel | null;
  readonly consumedAt: string | null;
}
