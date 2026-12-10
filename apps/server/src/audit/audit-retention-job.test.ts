import type { AuditRetention, Clock } from "@anton/domain";
import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../logging/logger.js";
import { AUDIT_PRUNE_INTERVAL_MS, startAuditRetentionJob } from "./audit-retention-job.js";

const NOW = Date.parse("2026-12-10T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function fakeLogger() {
  const errors: unknown[] = [];
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: (fields: unknown) => errors.push(fields),
  } as unknown as Logger;
  return { logger, errors };
}

function setup(retentionDays: number, prune: AuditRetention["prune"]) {
  const clock: Clock = { now: () => new Date(NOW) };
  const { logger, errors } = fakeLogger();
  let tick: (() => void) | undefined;
  const unref = vi.fn();
  const cleared: unknown[] = [];
  const job = startAuditRetentionJob({
    retention: { prune },
    retentionDays,
    clock,
    logger,
    setIntervalFn: (callback, ms) => {
      expect(ms).toBe(AUDIT_PRUNE_INTERVAL_MS);
      tick = callback;
      return { unref };
    },
    clearIntervalFn: (handle) => cleared.push(handle),
  });
  return { job, tick: () => tick?.(), unref, cleared, errors };
}

describe("audit retention job", () => {
  it("prunes at start with the injected clock, then on each tick", () => {
    const prune = vi.fn(() => 0);
    const { tick } = setup(30, prune);
    const cutoff = new Date(NOW - 30 * DAY).toISOString();
    expect(prune).toHaveBeenCalledWith(cutoff);
    tick();
    expect(prune).toHaveBeenCalledTimes(2);
  });

  it("keeps everything when retention is 0 and schedules nothing", () => {
    const prune = vi.fn(() => 0);
    const { tick, job } = setup(0, prune);
    tick();
    job.runOnce();
    expect(prune).not.toHaveBeenCalled();
  });

  it("unrefs the timer and clears it on stop", () => {
    const { unref, job, cleared } = setup(30, () => 0);
    expect(unref).toHaveBeenCalled();
    job.stop();
    expect(cleared).toHaveLength(1);
  });

  it("never throws out of the timer, and logs the code only", () => {
    const failing: AuditRetention["prune"] = () => {
      throw Object.assign(new Error("secret-detail sk-123"), { code: "write_failed" });
    };
    const { tick, errors } = setup(30, failing);
    expect(() => {
      tick();
    }).not.toThrow();
    expect(JSON.stringify(errors)).toContain("write_failed");
    expect(JSON.stringify(errors)).not.toContain("secret-detail");
  });
});
