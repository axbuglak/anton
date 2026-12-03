import type { NewRun, Run, RunChange, RunTransitionRecord, RunTransitionResult } from "./run.js";

// Synchronous like the other repositories: SQLite access and `withTransaction` are synchronous.
export interface RunRepository {
  /**
   * Stores a run in `received` and its first history row (from null, reason `accepted`).
   * Throws `run_already_active` when the conversation has a run in a transient status, and
   * `conversation_not_found` for an unknown conversation.
   */
  create(input: NewRun): Run;
  get(id: string): Run | null;
  /**
   * Compare-and-set plus one history row, in one transaction. Throws, in this order,
   * `invalid_run` (unknown status or reason, `error` with a target other than `failed`, `finishReason`
   * or `usage` with a target other than `completed`), `run_not_found`,
   * `illegal_run_transition` for (`expected`, `next`), then returns `stale` as a value when the
   * stored status is not `expected`. `completedAt` is set when `next` is terminal.
   * The message links in the change are written once and never replaced.
   */
  transition(runId: string, change: RunChange): RunTransitionResult;
  /** `sequence` ASC. Throws `run_not_found`. */
  listTransitions(runId: string): readonly RunTransitionRecord[];
  /** The run of the conversation that is in a transient status, if any. */
  findActiveByConversation(conversationId: string): Run | null;
  /**
   * Startup recovery: every run in a transient status becomes `interrupted` with the given
   * reason, in one transaction. Returns the ids of the runs changed. Call it only at startup,
   * before any run exists.
   */
  interruptUnfinished(reason: "server_restart"): readonly string[];
}
