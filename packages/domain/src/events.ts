import type { ToolExecutionOutcome } from "./tool-execution.js";

/** Why a run failed, as a closed set clients can branch on. The runtime list lives in `@anton/shared`. */
export type RunErrorCode =
  | "auth"
  | "rate-limit"
  | "timeout"
  | "invalid-request"
  | "unavailable"
  | "malformed-response"
  | "internal";

/**
 * Same shape as `Usage`, except `costUsd` accepts an explicit `undefined`.
 * Zod infers optional keys that way, and the schema must stay assignable to this type.
 */
export interface RunUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd?: number | undefined;
}

/** Fixed texts only: the message of a failed run is sent to clients, so it never carries provider output. */
export interface RunError {
  readonly code: RunErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

interface EventEnvelope<TType extends string, TPayload> {
  readonly type: TType;
  readonly version: 1;
  readonly runId: string;
  readonly conversationId: string;
  /** Per run, starts at 1, assigned by the bus. */
  readonly seq: number;
  /** UTC ISO string, assigned by the bus. */
  readonly timestamp: string;
  readonly payload: TPayload;
}

export type RunStartedEvent = EventEnvelope<"run.started", { readonly userMessageId: string }>;

export type AssistantDeltaEvent = EventEnvelope<
  "assistant.delta",
  { readonly messageId: string; readonly text: string }
>;

export type AssistantMessageEvent = EventEnvelope<
  "assistant.message",
  { readonly messageId: string; readonly text: string }
>;

export type RunCompletedEvent = EventEnvelope<
  "run.completed",
  {
    readonly messageId: string;
    readonly finishReason: "stop" | "length";
    readonly usage: RunUsage;
  }
>;

export type RunFailedEvent = EventEnvelope<
  "run.failed",
  { readonly messageId: string | null; readonly error: RunError }
>;

export type RunCancelledEvent = EventEnvelope<
  "run.cancelled",
  { readonly messageId: string | null }
>;

/**
 * Tool events carry facts only: never arguments, results or the provider's call id (CLAUDE.md,
 * audit rule). `callOrdinal` is the per-run call number the pipeline already uses for idempotency.
 * `toolId` is null when the model named a tool that does not exist (the name is never echoed).
 */
export type ToolRequestedEvent = EventEnvelope<
  "tool.requested",
  {
    /** The assistant message whose round asked for the call. */
    readonly messageId: string;
    readonly callOrdinal: number;
    readonly toolId: string | null;
  }
>;

export type ToolStartedEvent = EventEnvelope<
  "tool.started",
  { readonly callOrdinal: number; readonly toolId: string | null }
>;

export type ToolCompletedEvent = EventEnvelope<
  "tool.completed",
  {
    readonly callOrdinal: number;
    readonly toolId: string | null;
    /** The persisted `tool_executions` record of this call. */
    readonly executionId: string;
    readonly durationMs: number;
    readonly outcome: ToolExecutionOutcome;
  }
>;

/**
 * The run paused: a call needs the user's decision (P5-03, ADR-0039). Ids, the server-computed
 * summary and the expiry only: never the arguments, a note text or a memory text. The summary is
 * untrusted display text (derived from model arguments): render it as plain text.
 */
export type ApprovalRequiredEvent = EventEnvelope<
  "approval.required",
  {
    readonly approvalId: string;
    readonly callOrdinal: number;
    readonly toolId: string;
    readonly risk: "low" | "medium" | "high";
    readonly summary: string;
    /** UTC ISO string. */
    readonly expiresAt: string;
  }
>;

/** What became of an approval. `approved` and `rejected` are the user's decision. */
export type ApprovalDecidedStatus = "approved" | "rejected" | "expired" | "revoked";

export type ApprovalDecidedEvent = EventEnvelope<
  "approval.decided",
  { readonly approvalId: string; readonly status: ApprovalDecidedStatus }
>;

export type AntonEvent =
  | RunStartedEvent
  | AssistantDeltaEvent
  | AssistantMessageEvent
  | ToolRequestedEvent
  | ToolStartedEvent
  | ToolCompletedEvent
  | ApprovalRequiredEvent
  | ApprovalDecidedEvent
  | RunCompletedEvent
  | RunFailedEvent
  | RunCancelledEvent;

export type AntonEventType = AntonEvent["type"];

/** The last event of a run. Nothing is published after one of these. */
export type TerminalEventType = "run.completed" | "run.failed" | "run.cancelled";

// Plain `Omit` on a union collapses it to the common keys. Distributing keeps each variant's payload.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** What a producer hands to the bus. The bus assigns `seq` and `timestamp`. */
export type AntonEventInput = DistributiveOmit<AntonEvent, "seq" | "timestamp">;
