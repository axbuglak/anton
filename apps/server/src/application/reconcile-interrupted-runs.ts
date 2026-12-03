import type { ChatRepositories } from "@anton/domain";
import type { Logger } from "../logging/logger.js";

export interface ReconciliationResult {
  /** Runs that were in a transient status and are now `interrupted`. */
  readonly interruptedRuns: number;
  /** Streaming messages that no run accounted for, now `failed`. */
  readonly failedMessages: number;
}

/**
 * Startup reconciliation (ADR-0020): a process that died mid-run left runs in a transient status
 * and messages `streaming`. The runs become `interrupted` with their history kept, then the
 * messages still `streaming` become `failed`. The second step is the sweep for what no run covers:
 * a placeholder whose run row never got written, and rows from before runs were stored.
 *
 * It only writes state. It never calls the provider or a tool and replays nothing, so a side
 * effect of an interrupted run is never repeated. Idempotent: a second pass finds nothing.
 * Call it ONLY at startup, before the server listens and before any run exists.
 */
export function reconcileInterruptedRuns(
  repositories: Pick<ChatRepositories, "runs" | "messages">,
  logger: Logger,
): ReconciliationResult {
  const interruptedRuns = repositories.runs.interruptUnfinished("server_restart").length;
  const failedMessages = repositories.messages.failInterruptedStreaming();
  logger.info({ interruptedRuns, failedMessages }, "Reconciled interrupted runs");
  return { interruptedRuns, failedMessages };
}
