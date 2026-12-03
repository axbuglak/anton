import type { ChatRepositories } from "@anton/domain";
import type { Logger } from "../logging/logger.js";

export interface ReconciliationResult {
  /** Tool calls that were `running` when the process died, now `interrupted`. */
  readonly interruptedToolExecutions: number;
  /** Runs that were in a transient status and are now `interrupted`. */
  readonly interruptedRuns: number;
  /** Streaming messages that no run accounted for, now `failed`. */
  readonly failedMessages: number;
}

/**
 * Startup reconciliation (ADR-0020): a process that died mid-run left tool calls `running`, runs
 * in a transient status and messages `streaming`. The tool calls become `interrupted` first, so
 * no call stays `running` under a run that is already closed. Then the runs become `interrupted`
 * with their history kept, then the messages still `streaming` become `failed`. The last step is
 * the sweep for what no run covers: a placeholder whose run row never got written, and rows from
 * before runs were stored.
 *
 * It only writes state. It never calls the provider or a tool and replays nothing, so a side
 * effect of an interrupted run or tool call is never repeated (a call may have had an external
 * effect, and nothing here can tell). Idempotent: a second pass finds nothing.
 * Call it ONLY at startup, before the server listens and before any run exists.
 */
export function reconcileInterruptedRuns(
  repositories: Pick<ChatRepositories, "runs" | "messages" | "toolExecutions">,
  logger: Logger,
): ReconciliationResult {
  const interruptedToolExecutions = repositories.toolExecutions.interruptRunning().length;
  const interruptedRuns = repositories.runs.interruptUnfinished("server_restart").length;
  const failedMessages = repositories.messages.failInterruptedStreaming();
  logger.info(
    { interruptedToolExecutions, interruptedRuns, failedMessages },
    "Reconciled interrupted runs",
  );
  return { interruptedToolExecutions, interruptedRuns, failedMessages };
}
