import type { AuditRetention, Clock } from "@anton/domain";
import type { Logger } from "../logging/logger.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const AUDIT_PRUNE_INTERVAL_MS = MS_PER_DAY;

export interface AuditRetentionJob {
  /** One prune now. Never throws: a failure is logged by code. Returns rows removed. */
  runOnce(): number;
  /** Stops the daily timer. Safe to call twice. */
  stop(): void;
}

/**
 * Prunes audit rows older than `retentionDays` at start and then daily (ADR-0041). 0 keeps
 * everything. The timer is unref'd, never throws out of its callback, and is cleared on stop.
 * The cutoff comes from the injected clock.
 */
export function startAuditRetentionJob(parts: {
  readonly retention: AuditRetention;
  readonly retentionDays: number;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Injected for tests. */
  readonly setIntervalFn?: (callback: () => void, ms: number) => { unref(): unknown };
  readonly clearIntervalFn?: (handle: unknown) => void;
}): AuditRetentionJob {
  const { retention, retentionDays, clock, logger } = parts;

  function runOnce(): number {
    if (retentionDays <= 0) return 0;
    try {
      const cutoff = new Date(clock.now().getTime() - retentionDays * MS_PER_DAY).toISOString();
      const removed = retention.prune(cutoff);
      if (removed > 0) logger.info({ removed, retentionDays }, "audit rows pruned");
      return removed;
    } catch (error) {
      const code =
        error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : "unknown";
      logger.error({ code }, "audit prune failed");
      return 0;
    }
  }

  runOnce();
  if (retentionDays <= 0) return { runOnce, stop: () => undefined };
  const schedule = parts.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms));
  const clear =
    parts.clearIntervalFn ??
    ((handle) => {
      clearInterval(handle as NodeJS.Timeout);
    });
  const handle = schedule(runOnce, AUDIT_PRUNE_INTERVAL_MS);
  handle.unref();
  return {
    runOnce,
    stop: () => {
      clear(handle);
    },
  };
}
