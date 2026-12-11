// The verification logic of the restart recovery drill (P10-03, ADR-0064). Pure: it takes what
// the drill observed and returns closed fields only (check names and pass or fail), so a result
// holds no id, path, payload, port or timestamp that could identify the host or the data.

export const CHECK_NAMES = [
  "interrupted_run_reconciled",
  "waiting_run_kept",
  "approval_persisted",
  "approval_decidable_once",
  "approved_run_resumed",
  "readiness_ok_after_restart",
  "replay_safe_job_recovered",
  "non_replay_safe_job_not_replayed",
  "no_side_effect_repeated",
];

export const RESULT_KIND = "recovery-drill";
export const RESULT_SCHEMA_VERSION = 1;

const TERMINAL_RUN_STATUSES = ["completed", "failed", "cancelled"];

/**
 * @param {object} observed
 * @returns {{ kind: string, schemaVersion: number, ok: boolean, checks: Record<string, "pass"|"fail"> }}
 */
export function evaluateDrill(observed) {
  const job = observed.jobs;
  const verdicts = {
    // A run killed mid-answer must not stay "streaming" for ever.
    interrupted_run_reconciled: observed.stalledRunStatus === "interrupted",
    // A run waiting for a human decision is kept, not interrupted (ADR-0039).
    waiting_run_kept: observed.waitingRunStatusAfterRestart === "awaiting_approval",
    approval_persisted: observed.approvalStatusAfterRestart === "pending",
    // The first decision works, a second one is refused: single use.
    approval_decidable_once: observed.firstDecideHttp === 200 && observed.secondDecideHttp === 409,
    approved_run_resumed: TERMINAL_RUN_STATUSES.includes(observed.waitingRunFinalStatus),
    readiness_ok_after_restart: observed.readyHttp === 200,
    // Requeued by the lease rule: its first attempt ended as lease_expired, and it is not lost.
    replay_safe_job_recovered:
      job.replaySafe.firstAttemptOutcome === "lease_expired" &&
      ["queued", "scheduled", "running", "succeeded"].includes(job.replaySafe.status),
    // The job may already have acted: never repeated, no second attempt.
    non_replay_safe_job_not_replayed:
      job.nonReplaySafe.status === "failed" &&
      job.nonReplaySafe.lastErrorCode === "interrupted_not_replayed" &&
      job.nonReplaySafe.attempts === 1,
    // The effect marker survived and nothing acted twice (the rejected approval created no schedule).
    no_side_effect_repeated:
      observed.markersAfter === observed.markersBefore &&
      observed.markersBefore >= 1 &&
      observed.schedulesAfter === 0,
  };
  const checks = Object.fromEntries(
    CHECK_NAMES.map((name) => [name, verdicts[name] === true ? "pass" : "fail"]),
  );
  return {
    kind: RESULT_KIND,
    schemaVersion: RESULT_SCHEMA_VERSION,
    ok: Object.values(checks).every((value) => value === "pass"),
    checks,
  };
}
