import { describe, expect, it } from "vitest";
import { checkReadiness, WORKER_STALE_INTERVALS, type ReadinessDeps } from "./readiness.js";

const NOW = 1_000_000;
const INTERVAL = 1_000;

function deps(overrides: Partial<ReadinessDeps> = {}): ReadinessDeps {
  return {
    pingDatabase: () => undefined,
    appliedSchemaVersion: () => 19,
    expectedSchemaVersion: 19,
    providerConfigured: true,
    worker: () => ({ lastAliveAtMs: () => NOW - 10, aliveIntervalMs: INTERVAL }),
    now: () => NOW,
    ...overrides,
  };
}

describe("checkReadiness", () => {
  it("is ready when every part is fine", () => {
    expect(checkReadiness(deps())).toEqual({
      status: "ready",
      checks: { database: "ok", migrations: "ok", provider: "ok", worker: "ok" },
    });
  });

  it("is not ready when the database cannot answer, and the thrown text never leaves", () => {
    const result = checkReadiness(
      deps({
        pingDatabase: () => {
          throw new Error("unable to open /secret/path/anton.sqlite");
        },
      }),
    );
    expect(result.status).toBe("not_ready");
    expect(result.checks.database).toBe("fail");
    expect(result.checks.migrations).toBe("fail");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("is not ready when the schema is behind or unreadable", () => {
    expect(checkReadiness(deps({ appliedSchemaVersion: () => 18 })).checks.migrations).toBe("fail");
    expect(checkReadiness(deps({ appliedSchemaVersion: () => null })).checks.migrations).toBe(
      "fail",
    );
  });

  it("reports n/a, not a failure, when no provider is configured by design", () => {
    const result = checkReadiness(deps({ providerConfigured: false }));
    expect(result.status).toBe("ready");
    expect(result.checks.provider).toBe("n/a");
  });

  it("marks the worker stale after the allowed number of missed intervals", () => {
    const edge = NOW - INTERVAL * WORKER_STALE_INTERVALS;
    const at = (alive: number) =>
      checkReadiness(
        deps({ worker: () => ({ lastAliveAtMs: () => alive, aliveIntervalMs: INTERVAL }) }),
      ).checks.worker;
    expect(at(edge)).toBe("ok");
    expect(at(edge - 1)).toBe("fail");
  });

  it("fails a worker that never marked itself, and reports n/a when none is configured", () => {
    const never = { lastAliveAtMs: () => undefined, aliveIntervalMs: INTERVAL };
    expect(checkReadiness(deps({ worker: () => never })).checks.worker).toBe("fail");
    const none = checkReadiness(deps({ worker: () => undefined }));
    expect(none.checks.worker).toBe("n/a");
    expect(none.status).toBe("ready");
  });
});
