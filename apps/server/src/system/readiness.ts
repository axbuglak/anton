import type { Readiness, ReadinessCheckResult } from "@anton/shared";

/** A worker that missed this many of its own intervals is stale. */
export const WORKER_STALE_INTERVALS = 3;

export interface WorkerLiveness {
  lastAliveAtMs(): number | undefined;
  readonly aliveIntervalMs: number;
}

export interface ReadinessDeps {
  /** True when the database answers a trivial read. Must not throw out: a throw is a failure. */
  readonly pingDatabase: () => void;
  /** Highest applied migration version, read from the database. */
  readonly appliedSchemaVersion: () => number | null;
  /** The newest migration this build ships. */
  readonly expectedSchemaVersion: number;
  /** A model is wired. Never a call: it costs money and can hang. False reports `n/a`. */
  readonly providerConfigured: boolean;
  /** Undefined until the worker is wired, or when none runs: reported as `n/a`, never as failing. */
  readonly worker: () => WorkerLiveness | undefined;
  readonly now: () => number;
}

function attempt(check: () => boolean): ReadinessCheckResult {
  try {
    return check() ? "ok" : "fail";
  } catch {
    // The cause is deliberately dropped: the answer is public and holds closed words only.
    return "fail";
  }
}

function workerResult(deps: ReadinessDeps): ReadinessCheckResult {
  const worker = deps.worker();
  if (worker === undefined) return "n/a";
  const alive = worker.lastAliveAtMs();
  if (alive === undefined) return "fail";
  return deps.now() - alive <= worker.aliveIntervalMs * WORKER_STALE_INTERVALS ? "ok" : "fail";
}

/**
 * Readiness (ADR-0064): the database answers, the schema is at the version this build expects, a
 * model is configured and the job worker is alive. Integration health is not an input: a down
 * integration must never take the whole server out of rotation (ADR-0056).
 */
export function checkReadiness(deps: ReadinessDeps): Readiness {
  const database = attempt(() => {
    deps.pingDatabase();
    return true;
  });
  const migrations =
    database === "fail"
      ? "fail"
      : attempt(() => deps.appliedSchemaVersion() === deps.expectedSchemaVersion);
  const checks = {
    database,
    migrations,
    // No model by design is a valid way to run (chat answers 503 model_unavailable): n/a, not a failure.
    provider: deps.providerConfigured ? ("ok" as const) : ("n/a" as const),
    worker: workerResult(deps),
  };
  const ready = Object.values(checks).every((result) => result !== "fail");
  return { status: ready ? "ready" : "not_ready", checks };
}
