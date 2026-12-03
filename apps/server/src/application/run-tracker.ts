import { isTerminalRunStatus } from "@anton/domain";
import type {
  NewRun,
  Run,
  RunChange,
  RunError,
  RunRepository,
  RunStatus,
  RunTransitionReason,
} from "@anton/domain";
import type { Logger } from "../logging/logger.js";
import { describeError } from "./log-fields.js";

/**
 * Another writer moved the run first. Carries only the two statuses, so the message stays fixed
 * and free of content.
 */
export class StaleRunError extends Error {
  readonly expected: RunStatus;
  readonly actualStatus: RunStatus;

  constructor(expected: RunStatus, actualStatus: RunStatus) {
    super("The run was already moved to another status.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.expected = expected;
    this.actualStatus = actualStatus;
  }
}

/**
 * The use case's view of the durable state machine: thin helpers over `RunRepository`, which owns
 * the transition table and the compare-and-set. Plain functions, no class per state.
 */
export interface RunTracker {
  begin(input: NewRun): Run;
  /** Throws `StaleRunError` when the stored status is not `change.expected`, and repository errors as they are. */
  advance(runId: string, change: RunChange): Run;
  /**
   * For paths that are already failing or settling: never throws, and logs only the error code and
   * the run id. Returns whether the change was stored.
   */
  tryAdvance(runId: string, change: RunChange): boolean;
  /** Like `tryAdvance` to `failed`, from whatever transient status the run is in. Does nothing for a missing or finished run. */
  tryFail(runId: string, reason: RunTransitionReason, error: RunError): boolean;
}

export function createRunTracker(runs: RunRepository, logger: Logger): RunTracker {
  function begin(input: NewRun): Run {
    return runs.create(input);
  }

  function advance(runId: string, change: RunChange): Run {
    const result = runs.transition(runId, change);
    if (result.outcome === "stale") {
      throw new StaleRunError(change.expected, result.actualStatus);
    }
    return result.run;
  }

  function tryAdvance(runId: string, change: RunChange): boolean {
    try {
      advance(runId, change);
      return true;
    } catch (error) {
      logger.error({ runId, next: change.next, ...describeError(error) }, "run transition failed");
      return false;
    }
  }

  function tryFail(runId: string, reason: RunTransitionReason, error: RunError): boolean {
    try {
      const current = runs.get(runId);
      if (current === null || isTerminalRunStatus(current.status)) {
        return false;
      }
      advance(runId, { expected: current.status, next: "failed", reason, error });
      return true;
    } catch (failure) {
      logger.error({ runId, ...describeError(failure) }, "failing the run failed");
      return false;
    }
  }

  return { begin, advance, tryAdvance, tryFail };
}
