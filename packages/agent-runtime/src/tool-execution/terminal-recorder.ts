import { RepositoryError } from "@anton/domain";
import type { NewTerminalToolExecution, ToolExecutionRepository } from "@anton/domain";
import { ToolPipelineError } from "./contracts.js";

export type TerminalRecordResult =
  | { readonly kind: "recorded" }
  /** The idempotency key already has a row. Nothing was written. */
  | { readonly kind: "duplicate" };

/**
 * Stores a call that never ran (rejected or cancelled before start). A duplicate key is a
 * result, because the caller answers it with `duplicate_call`. Any other storage failure is
 * fail closed: the application cannot keep its record, so it stops (`ToolPipelineError`).
 */
export function recordTerminalCall(
  executions: ToolExecutionRepository,
  row: NewTerminalToolExecution,
): TerminalRecordResult {
  try {
    executions.recordTerminal(row);
    return { kind: "recorded" };
  } catch (error) {
    if (error instanceof RepositoryError && error.code === "duplicate_tool_execution") {
      return { kind: "duplicate" };
    }
    throw new ToolPipelineError("intent_not_recorded");
  }
}
