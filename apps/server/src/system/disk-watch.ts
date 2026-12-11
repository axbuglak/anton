import type { DiskWarningCode } from "@anton/shared";
import type { DiskConfig } from "../config/app-config.js";
import type { Logger } from "../logging/logger.js";
import { evaluateDisk, type DiskProbe } from "./disk-usage.js";

export const DISK_WATCH_INTERVAL_MS = 15 * 60 * 1000;
/** The fixed label of the notification: the notification kind is `integration_error`. */
export const DISK_NOTIFICATION_LABEL = "disk";

export interface DiskWatch {
  /** One check now. Returns the warnings raised by this check (new ones only). Never throws. */
  runOnce(): readonly DiskWarningCode[];
  stop(): void;
}

/**
 * Checks the sizes on a timer and notifies ONCE when a threshold is first crossed (ADR-0064). The
 * warning is armed again only after the value goes back under its threshold, so a database that
 * stays big does not notify every interval. Text is fixed: a code and the label `disk`, no path
 * and no size. It never deletes, truncates or checkpoints anything.
 */
export function startDiskWatch(parts: {
  readonly probe: DiskProbe;
  readonly thresholds: DiskConfig;
  readonly notify: (info: { readonly integration: string; readonly code: string }) => void;
  readonly logger: Logger;
  readonly intervalMs?: number;
  /** Injected for tests. */
  readonly setIntervalFn?: (callback: () => void, ms: number) => { unref(): unknown };
  readonly clearIntervalFn?: (handle: unknown) => void;
}): DiskWatch {
  const active = new Set<DiskWarningCode>();

  function runOnce(): readonly DiskWarningCode[] {
    try {
      const warnings = evaluateDisk(parts.probe.read(), parts.thresholds);
      const raised = warnings.filter((code) => !active.has(code));
      active.clear();
      for (const code of warnings) active.add(code);
      for (const code of raised) {
        parts.logger.warn({ code }, "disk growth warning");
        parts.notify({ integration: DISK_NOTIFICATION_LABEL, code });
      }
      return raised;
    } catch {
      parts.logger.error({ code: "disk_watch_failed" }, "disk watch failed");
      return [];
    }
  }

  runOnce();
  const schedule = parts.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms));
  const clear =
    parts.clearIntervalFn ??
    ((handle) => {
      clearInterval(handle as NodeJS.Timeout);
    });
  const handle = schedule(runOnce, parts.intervalMs ?? DISK_WATCH_INTERVAL_MS);
  handle.unref();
  return {
    runOnce,
    stop: () => {
      clear(handle);
    },
  };
}
