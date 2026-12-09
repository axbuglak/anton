import type { ToolExecution, ToolExecutionOutcome } from "./tool-execution.js";
import type { PolicyOutcome } from "./tool-policy.js";

export interface NewToolExecution {
  readonly id: string;
  readonly runId: string;
  readonly idempotencyKey: string;
  /** Null is not allowed here: an unknown tool is recorded through `recordTerminal`. */
  readonly toolId: string;
  readonly argumentsHash: string;
  /** The policy decision that let the call run: always `allow`. Omitted by callers without policy. */
  readonly policy?: PolicyOutcome;
}

/**
 * A call that never started running: refused before `execute`, or cancelled before it began.
 * Stored in one insert, already terminal.
 */
export interface NewTerminalToolExecution {
  readonly id: string;
  readonly runId: string;
  readonly idempotencyKey: string;
  /** Null for an unknown tool. */
  readonly toolId: string | null;
  /** Null when the call was refused before its arguments were validated. */
  readonly argumentsHash: string | null;
  readonly outcome: Extract<ToolExecutionOutcome, { status: "rejected" | "cancelled" }>;
  /** Set when policy had already decided before the call stopped. */
  readonly policy?: PolicyOutcome;
}

/** How a running call ends. A rejection never runs, so it is not here. */
export type ToolExecutionFinish = Exclude<ToolExecutionOutcome, { status: "rejected" }>;

export type ToolExecutionCompletion =
  | { readonly outcome: "updated"; readonly execution: ToolExecution }
  | { readonly outcome: "stale"; readonly actualStatus: ToolExecution["status"] };

// Synchronous like the other repositories: SQLite access and `withTransaction` are synchronous.
export interface ToolExecutionRepository {
  /**
   * Records the intent to run, with status `running`, before the tool is called. Throws, in this
   * order, `invalid_tool_execution` (malformed ids, key or hash), `run_not_found`, then
   * `duplicate_tool_execution` when the idempotency key is already stored.
   */
  begin(input: NewToolExecution): ToolExecution;
  /**
   * One insert of a row that is already terminal (`rejected` or `cancelled`). Same checks and
   * order as `begin`. `completedAt` equals `startedAt`.
   */
  recordTerminal(input: NewTerminalToolExecution): ToolExecution;
  /**
   * Compare-and-set from `running`, in one statement. Throws, in this order,
   * `invalid_tool_execution` (a finish that does not fit its status, such as a negative
   * `resultChars`), then `tool_execution_not_found`. Returns `stale` as a value, with the stored
   * status, when the row is no longer `running` (for example startup recovery interrupted it).
   * `completedAt` is set.
   */
  complete(id: string, finish: ToolExecutionFinish): ToolExecutionCompletion;
  get(id: string): ToolExecution | null;
  /** `startedAt` ASC, then `id` ASC. Throws `run_not_found`. */
  listByRun(runId: string): readonly ToolExecution[];
  /**
   * Startup recovery: every execution still `running` belongs to a process that died, so it
   * becomes `interrupted` with `completedAt` set, in one transaction. Idempotent. Returns the ids
   * changed. Call it only at startup, before any run exists.
   */
  interruptRunning(): readonly string[];
}
