export interface ActiveRun {
  readonly runId: string;
  readonly conversationId: string;
  readonly controller: AbortController;
  /** `cancelling` once a cancel was requested, so a second cancel is a no-op. */
  status: "running" | "cancelling";
  /** Created at claim time and resolved by `release`, so `idle()` can await every run. */
  readonly finished: Promise<void>;
  /** Resolves `finished`. `release` calls it, and calling it twice is harmless. */
  markFinished(): void;
}

export interface ActiveRuns {
  /**
   * Synchronous, so check-and-set is atomic on the single event loop. "busy" means the
   * conversation already has a run, "full" means `maxConcurrent` runs are active.
   */
  claim(conversationId: string, runId: string): ActiveRun | "busy" | "full";
  get(runId: string): ActiveRun | undefined;
  /** Includes `cancelling` runs: the slot stays taken until the run releases it. */
  getByConversation(conversationId: string): ActiveRun | undefined;
  /** Removes the run, frees its conversation and resolves `finished`. Unknown ids are ignored. */
  release(runId: string): void;
  /** Aborts every controller. Runs stay registered until they release themselves. */
  abortAll(): void;
  readonly size: number;
  /** Resolves when no run is registered, including runs claimed while waiting. */
  idle(): Promise<void>;
}

/**
 * Registry of in-flight runs: one per conversation, at most `maxConcurrent` overall. A small
 * Repository-like store, so it holds no policy beyond those two limits.
 */
export function createActiveRuns(maxConcurrent: number): ActiveRuns {
  const byConversation = new Map<string, ActiveRun>();
  const byRun = new Map<string, ActiveRun>();

  function claim(conversationId: string, runId: string): ActiveRun | "busy" | "full" {
    if (byConversation.has(conversationId)) {
      return "busy";
    }
    if (byRun.size >= maxConcurrent) {
      return "full";
    }
    const run = createRun(conversationId, runId);
    byConversation.set(conversationId, run);
    byRun.set(runId, run);
    return run;
  }

  function release(runId: string): void {
    const run = byRun.get(runId);
    if (run === undefined) {
      return;
    }
    byRun.delete(runId);
    byConversation.delete(run.conversationId);
    run.markFinished();
  }

  function abortAll(): void {
    for (const run of byRun.values()) {
      run.status = "cancelling";
      run.controller.abort();
    }
  }

  // A run can be claimed while we wait, so check again after every round.
  async function idle(): Promise<void> {
    while (byRun.size > 0) {
      await Promise.all([...byRun.values()].map((run) => run.finished));
    }
  }

  return {
    claim,
    get: (runId) => byRun.get(runId),
    getByConversation: (conversationId) => byConversation.get(conversationId),
    release,
    abortAll,
    get size() {
      return byRun.size;
    },
    idle,
  };
}

function createRun(conversationId: string, runId: string): ActiveRun {
  let markFinished: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    markFinished = resolve;
  });
  return {
    runId,
    conversationId,
    controller: new AbortController(),
    status: "running",
    finished,
    markFinished,
  };
}
