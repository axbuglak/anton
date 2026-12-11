import { describe, expect, it } from "vitest";
import { CHECK_NAMES, evaluateDrill } from "./recovery-drill/verify.mjs";

function good() {
  return {
    stalledRunStatus: "interrupted",
    waitingRunStatusAfterRestart: "awaiting_approval",
    approvalStatusAfterRestart: "pending",
    firstDecideHttp: 200,
    secondDecideHttp: 409,
    waitingRunFinalStatus: "completed",
    readyHttp: 200,
    jobs: {
      replaySafe: { status: "queued", attempts: 1, firstAttemptOutcome: "lease_expired" },
      nonReplaySafe: {
        status: "failed",
        attempts: 1,
        lastErrorCode: "interrupted_not_replayed",
        firstAttemptOutcome: "lease_expired",
      },
    },
    markersBefore: 1,
    markersAfter: 1,
    schedulesAfter: 0,
  };
}

describe("recovery drill verification", () => {
  it("passes every check for a clean recovery, with closed fields only", () => {
    const result = evaluateDrill(good());
    expect(result.ok).toBe(true);
    expect(Object.keys(result.checks)).toEqual(CHECK_NAMES);
    expect(Object.keys(result).sort()).toEqual(["checks", "kind", "ok", "schemaVersion"]);
  });

  it.each([
    ["interrupted_run_reconciled", (o) => (o.stalledRunStatus = "model_running")],
    ["waiting_run_kept", (o) => (o.waitingRunStatusAfterRestart = "interrupted")],
    ["approval_persisted", (o) => (o.approvalStatusAfterRestart = "expired")],
    ["approval_decidable_once", (o) => (o.secondDecideHttp = 200)],
    ["approved_run_resumed", (o) => (o.waitingRunFinalStatus = "awaiting_approval")],
    ["readiness_ok_after_restart", (o) => (o.readyHttp = 503)],
    ["replay_safe_job_recovered", (o) => (o.jobs.replaySafe.firstAttemptOutcome = "running")],
    ["non_replay_safe_job_not_replayed", (o) => (o.jobs.nonReplaySafe.status = "queued")],
    ["non_replay_safe_job_not_replayed", (o) => (o.jobs.nonReplaySafe.attempts = 2)],
    ["no_side_effect_repeated", (o) => (o.markersAfter = 2)],
    ["no_side_effect_repeated", (o) => (o.schedulesAfter = 1)],
    ["no_side_effect_repeated", (o) => (o.markersBefore = o.markersAfter = 0)],
  ])("fails %s when the observation breaks it", (name, mutate) => {
    const observed = good();
    mutate(observed);
    const result = evaluateDrill(observed);
    expect(result.checks[name]).toBe("fail");
    expect(result.ok).toBe(false);
  });
});

describe("--out path (P10-03)", () => {
  const root = "/repo";
  it("accepts a relative path inside storage/", async () => {
    const { resolveOutPath } = await import("./recovery-drill/out-path.mjs");
    expect(resolveOutPath("storage/drill.json", root)).toBe("/repo/storage/drill.json");
  });
  it.each(["/tmp/x.json", "../x.json", "storage/../x.json", "storage", "other/x.json"])(
    "refuses %s",
    async (value) => {
      const { resolveOutPath } = await import("./recovery-drill/out-path.mjs");
      expect(() => resolveOutPath(value, root)).toThrow("inside storage/");
    },
  );
});

describe("child tracking (P10-03)", () => {
  it("tracks a spawned child until it exits and kills it on demand", async () => {
    const { spawn } = await import("node:child_process");
    const { trackChild, liveChildCount, killTrackedNow } =
      await import("./benchmark-host/safety.mjs");
    const child = trackChild(spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"]));
    expect(liveChildCount()).toBeGreaterThanOrEqual(1);
    const exited = new Promise((res) => child.once("exit", res));
    killTrackedNow();
    await exited;
    expect(liveChildCount()).toBe(0);
  });
});
