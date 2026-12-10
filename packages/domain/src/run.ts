import type { RunError, RunErrorCode } from "./events.js";
import { RepositoryError } from "./repository-errors.js";
import type { Usage } from "./usage.js";

export const RUN_STATUSES = [
  "received",
  "context_building",
  "model_running",
  "tool_policy_check",
  "awaiting_approval",
  "tool_running",
  "continuing_model",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

/** A run in one of these is still alive. At most one per conversation. */
export const TRANSIENT_RUN_STATUSES = [
  "received",
  "context_building",
  "model_running",
  "tool_policy_check",
  "awaiting_approval",
  "tool_running",
  "continuing_model",
] as const satisfies readonly RunStatus[];

/**
 * Transient statuses that startup reconciliation interrupts. `awaiting_approval` is NOT one of
 * them: that run is waiting for a person, nothing is executing, and the decision survives a
 * restart (P5-03, ADR-0039). Everything else was executing in a process that is gone.
 */
export const RECONCILED_RUN_STATUSES = [
  "received",
  "context_building",
  "model_running",
  "tool_policy_check",
  "tool_running",
  "continuing_model",
] as const satisfies readonly RunStatus[];

/** Final: no transition leaves these, and `completedAt` is set. */
export const TERMINAL_RUN_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const satisfies readonly RunStatus[];

/**
 * The single source of truth for legal moves. Self-transitions are illegal.
 * `interrupted` is a failure variant set by startup reconciliation and by the
 * `orphaned_active_run` self-heal in sendMessage; it is a legal target from every
 * transient status.
 */
export const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  received: ["context_building", "failed", "cancelled", "interrupted"],
  context_building: ["model_running", "failed", "cancelled", "interrupted"],
  model_running: ["tool_policy_check", "completed", "failed", "cancelled", "interrupted"],
  tool_policy_check: [
    "awaiting_approval",
    "tool_running",
    "continuing_model",
    "failed",
    "cancelled",
    "interrupted",
  ],
  awaiting_approval: ["tool_running", "continuing_model", "failed", "cancelled", "interrupted"],
  // A call in the round needs the user's approval: the run pauses durably (P5-03, ADR-0039).
  tool_running: ["awaiting_approval", "continuing_model", "failed", "cancelled", "interrupted"],
  continuing_model: ["tool_policy_check", "completed", "failed", "cancelled", "interrupted"],
  completed: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};

/** Why a transition happened. A closed list so history rows stay queryable and carry no free text. */
export const RUN_TRANSITION_REASONS = [
  "accepted",
  "input_stored",
  "request_sent",
  "answer_complete",
  "tool_calls_requested",
  "tools_started",
  "tools_finished",
  "approval_required",
  "approval_resumed",
  "limit_reached",
  "provider_error",
  "deadline_exceeded",
  "persist_failed",
  "bus_refused",
  "internal_error",
  "user_cancel",
  "server_shutdown",
  "server_restart",
  "orphaned_active_run",
] as const;

export type RunTransitionReason = (typeof RUN_TRANSITION_REASONS)[number];

export interface Run {
  readonly id: string;
  readonly conversationId: string;
  readonly status: RunStatus;
  readonly providerId: string;
  readonly modelId: string | null;
  readonly userMessageId: string | null;
  readonly assistantMessageId: string | null;
  /** UTC ISO string. */
  readonly startedAt: string;
  /** UTC ISO string. Moves on every transition. */
  readonly updatedAt: string;
  /** UTC ISO string. Set exactly when the status is terminal. */
  readonly completedAt: string | null;
  /** Set only on `failed`. */
  readonly errorCode: RunErrorCode | null;
  readonly errorRetryable: boolean | null;
  /** Set only on `completed`. */
  readonly finishReason: "stop" | "length" | null;
  /**
   * Set on any terminal run that spent tokens and only when the provider reported them: a
   * failed, cancelled or interrupted run can carry it too. Never estimated.
   */
  readonly usage: Usage | null;
}

export interface NewRun {
  readonly id: string;
  readonly conversationId: string;
  readonly providerId: string;
  readonly modelId: string | null;
}

/** A compare-and-set on status: applied only if the stored status equals `expected`. */
export interface RunChange {
  readonly expected: RunStatus;
  readonly next: RunStatus;
  readonly reason: RunTransitionReason;
  /** Required with `next: "failed"`, and only there. */
  readonly error?: RunError;
  /** Only with `next: "completed"`. */
  readonly finishReason?: "stop" | "length";
  /** Only with a terminal `next` (completed, failed, cancelled, interrupted). */
  readonly usage?: Usage;
  /** Linked once: a later value never replaces an existing one (COALESCE). */
  readonly userMessageId?: string;
  /** Linked once: a later value never replaces an existing one (COALESCE). */
  readonly assistantMessageId?: string;
}

export type RunTransitionResult =
  | { readonly outcome: "updated"; readonly run: Run }
  | { readonly outcome: "stale"; readonly actualStatus: RunStatus };

/** One row of the audit history. `sequence` starts at 1, and `from` is null only there. */
export interface RunTransitionRecord {
  readonly runId: string;
  readonly sequence: number;
  readonly from: RunStatus | null;
  readonly to: RunStatus;
  /** UTC ISO string. */
  readonly at: string;
  readonly reason: RunTransitionReason;
}

export function isRunStatus(value: unknown): value is RunStatus {
  return RUN_STATUSES.includes(value as RunStatus);
}

export function isTransientRunStatus(status: RunStatus): boolean {
  return (TRANSIENT_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return (TERMINAL_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

/** `failed` and `interrupted` both end a run without an answer. */
export function isFailureStatus(status: RunStatus): boolean {
  return status === "failed" || status === "interrupted";
}

export function isAllowedRunTransition(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

/** An illegal transition is a programming error, not a runtime race. */
export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (!isAllowedRunTransition(from, to)) {
    throw new IllegalRunTransitionError(from, to);
  }
}

/** Carries only the two enum values, so the message stays free of caller content. */
export class IllegalRunTransitionError extends RepositoryError {
  readonly from: RunStatus;
  readonly to: RunStatus;

  constructor(from: RunStatus, to: RunStatus) {
    super("illegal_run_transition");
    this.from = from;
    this.to = to;
  }
}
