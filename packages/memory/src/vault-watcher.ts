import { MEMORY_INDEX_ERROR_CODES } from "./errors.js";
import { IndexQueueFullError } from "./serialized-indexer.js";
import { WATCH_ERROR_CODES } from "./ports.js";
import type { VaultChangeListener, VaultChangeSource, WatchErrorCode } from "./ports.js";

/** Every code the status endpoint can report. Fixed words only: never a path or note text. */
export const MEMORY_STATUS_ERROR_CODES = [
  ...MEMORY_INDEX_ERROR_CODES,
  ...WATCH_ERROR_CODES,
  "scan_failed",
  "index_failed",
] as const;
export type MemoryStatusErrorCode = (typeof MEMORY_STATUS_ERROR_CODES)[number];

export type WatcherState = "disabled" | "running" | "degraded";
export type ScanReason = "startup" | "watcher";

export const DEFAULT_WATCH_QUIET_MS = 750;
/** A file that is written without a pause still gets indexed after this long. */
export const DEFAULT_WATCH_MAX_DELAY_MS = 10_000;
/** After a max-delay fire, the same note is not re-indexed again before this has passed. */
export const DEFAULT_WATCH_COOLDOWN_MS = 30_000;
/** Distinct notes waiting for their quiet period. Beyond this a full scan replaces the queue. */
export const DEFAULT_WATCH_MAX_PENDING = 500;
/** The first watcher scan is immediate, later ones wait until this has passed since the last start. */
export const DEFAULT_WATCH_MIN_SCAN_INTERVAL_MS = 30_000;
/** Safety net for a watch that went silent without an error. */
export const DEFAULT_WATCH_SAFETY_SCAN_MS = 10 * 60_000;
/** The backoff only starts over after the watch stayed up this long. */
export const DEFAULT_WATCH_HEALTHY_MS = 60_000;
export const DEFAULT_WATCH_BACKOFF_INITIAL_MS = 1_000;
export const DEFAULT_WATCH_BACKOFF_MAX_MS = 5 * 60_000;
/** `close()` waits this long for a running scan, then gives up waiting (the scan is told to stop). */
export const DEFAULT_WATCH_CLOSE_WAIT_MS = 5_000;
/** A note that looked gone is checked once more after this, before its row is removed. */
export const DEFAULT_WATCH_VERIFY_MS = 2_000;

export interface VaultWatcherDeps {
  readonly source: VaultChangeSource;
  /**
   * Must serialize with other index writes (see `serializeIndexer`). With `keepIfGone` a note that
   * cannot be read as gone answers `missing` instead of being removed.
   */
  readonly indexNote: (path: string, options: { readonly keepIfGone: boolean }) => Promise<unknown>;
  /** A full catch-up scan. A throw is reported as `scan_failed`. It should stop early when `signal` aborts. */
  readonly scan: (reason: ScanReason, signal: AbortSignal) => Promise<void>;
  /** Called with a fixed code for every problem the watcher meets. */
  readonly onError?: (code: MemoryStatusErrorCode) => void;
  readonly quietMs?: number;
  readonly maxDelayMs?: number;
  readonly cooldownMs?: number;
  readonly maxPending?: number;
  readonly minScanIntervalMs?: number;
  readonly safetyScanMs?: number;
  readonly healthyMs?: number;
  readonly backoffInitialMs?: number;
  readonly backoffMaxMs?: number;
  readonly closeWaitMs?: number;
  readonly verifyMs?: number;
}

export interface VaultWatcher {
  /** Never rejects: a source that cannot start leaves the watcher `degraded` and retries. A no-op after `close`. */
  start(): Promise<void>;
  /** Stops timers and the source, then waits (bounded) for work already started. */
  close(): Promise<void>;
  state(): WatcherState;
  /** Resolves when no scan or index call is running. For tests and shutdown. */
  idle(): Promise<void>;
}

interface Pending {
  readonly firstAt: number;
  readonly timer: NodeJS.Timeout;
}

function watchCodeOf(error: unknown): WatchErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "watch_limit" ? "watch_limit" : "watch_failed";
}

/**
 * Turns raw change events into indexer calls: bursts for one note collapse into one `indexNote`
 * after a quiet period (bounded by a maximum delay, then a cool-down), too many distinct notes fall
 * back to a full scan, full scans are rate limited, and a dead source is restarted with capped
 * exponential backoff, each attempt followed by a (rate limited) scan that repairs whatever was
 * missed. It holds no note content and never throws to its caller (ADR-0031).
 */
export function createVaultWatcher(deps: VaultWatcherDeps): VaultWatcher {
  const quietMs = deps.quietMs ?? DEFAULT_WATCH_QUIET_MS;
  const maxDelayMs = deps.maxDelayMs ?? DEFAULT_WATCH_MAX_DELAY_MS;
  const cooldownMs = deps.cooldownMs ?? DEFAULT_WATCH_COOLDOWN_MS;
  const maxPending = deps.maxPending ?? DEFAULT_WATCH_MAX_PENDING;
  const minScanIntervalMs = deps.minScanIntervalMs ?? DEFAULT_WATCH_MIN_SCAN_INTERVAL_MS;
  const safetyScanMs = deps.safetyScanMs ?? DEFAULT_WATCH_SAFETY_SCAN_MS;
  const healthyMs = deps.healthyMs ?? DEFAULT_WATCH_HEALTHY_MS;
  const backoffInitialMs = deps.backoffInitialMs ?? DEFAULT_WATCH_BACKOFF_INITIAL_MS;
  const backoffMaxMs = deps.backoffMaxMs ?? DEFAULT_WATCH_BACKOFF_MAX_MS;
  const closeWaitMs = deps.closeWaitMs ?? DEFAULT_WATCH_CLOSE_WAIT_MS;
  const verifyMs = deps.verifyMs ?? DEFAULT_WATCH_VERIFY_MS;

  let state: WatcherState = "disabled";
  let closed = false;
  // A function, so the checks after an await are not narrowed away: close() can run meanwhile.
  const isClosed = (): boolean => closed;
  let generation = 0;
  let attempt = 0;
  let healthySince = 0;
  let lastScanAt = Number.NEGATIVE_INFINITY;
  let restartTimer: NodeJS.Timeout | undefined;
  let scanTimer: NodeJS.Timeout | undefined;
  let scanDueAt = 0;
  let safetyTimer: NodeJS.Timeout | undefined;
  let scanReason: ScanReason = "watcher";
  let scanRunning = false;
  let rescanAfterRun = false;
  const abort = new AbortController();
  const pending = new Map<string, Pending>();
  const cooldownUntil = new Map<string, number>();
  const verifyTimers = new Set<NodeJS.Timeout>();
  const inflight = new Set<Promise<void>>();

  const report = (code: MemoryStatusErrorCode): void => {
    try {
      deps.onError?.(code);
    } catch {
      // A broken reporter must not break the watcher.
    }
  };

  function track(work: () => Promise<void>): void {
    const promise = work().finally(() => inflight.delete(promise));
    inflight.add(promise);
  }

  function requestScan(delayMs: number, reason: ScanReason): void {
    if (closed) return;
    if (scanRunning) {
      // One flag, however many requests: the trailing scan still honours the minimum interval.
      rescanAfterRun = true;
      return;
    }
    if (scanTimer !== undefined) {
      // Already waiting: it will start after every event seen so far.
      return;
    }
    const wait = Math.max(delayMs, lastScanAt + minScanIntervalMs - Date.now());
    scanReason = reason;
    scanDueAt = Date.now() + wait;
    scanTimer = setTimeout(runScan, wait);
    scanTimer.unref();
  }

  function runScan(): void {
    scanTimer = undefined;
    scanRunning = true;
    lastScanAt = Date.now();
    // A scan lists the vault after this point, so queued single-note work is covered by it.
    clearPending();
    track(async () => {
      try {
        await deps.scan(scanReason, abort.signal);
      } catch {
        report("scan_failed");
      } finally {
        scanRunning = false;
        if (rescanAfterRun && !closed) {
          rescanAfterRun = false;
          requestScan(quietMs, "watcher");
        }
      }
    });
  }

  function clearPending(): void {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
  }

  function fire(path: string, byMaxDelay: boolean): void {
    pending.delete(path);
    if (closed) return;
    if (byMaxDelay) {
      if (cooldownUntil.size >= maxPending) cooldownUntil.clear();
      cooldownUntil.set(path, Date.now() + cooldownMs);
    }
    track(async () => {
      try {
        const outcome = await deps.indexNote(path, { keepIfGone: true });
        if (outcome === "missing") scheduleVerify(path);
      } catch (error) {
        if (error instanceof IndexQueueFullError) {
          requestScan(quietMs, "watcher");
          return;
        }
        report("index_failed");
      }
    });
  }

  // An atomic save can be caught between "temp file written" and "renamed over the note": the note
  // looks gone for a moment. Check once more before its row is removed.
  function scheduleVerify(path: string): void {
    if (closed) return;
    const timer = setTimeout(() => {
      verifyTimers.delete(timer);
      if (closed) return;
      track(async () => {
        try {
          await deps.indexNote(path, { keepIfGone: false });
        } catch (error) {
          if (error instanceof IndexQueueFullError) requestScan(quietMs, "watcher");
          else report("index_failed");
        }
      });
    }, verifyMs);
    timer.unref();
    verifyTimers.add(timer);
  }

  function noteChanged(path: string): void {
    if (closed) return;
    // A scan that starts soon will see this change. A rate-limited one that is far off would delay
    // the note too much, so it gets its own timer (cleared when the scan starts). One that is
    // running may already have passed this note, so it gets one trailing scan instead.
    if (scanTimer !== undefined && scanDueAt - Date.now() <= maxDelayMs) return;
    if (scanRunning) {
      rescanAfterRun = true;
      return;
    }
    const now = Date.now();
    const existing = pending.get(path);
    if (existing === undefined && pending.size >= maxPending) {
      clearPending();
      requestScan(quietMs, "watcher");
      return;
    }
    if (existing !== undefined) clearTimeout(existing.timer);
    const firstAt = existing?.firstAt ?? now;
    const untilMax = firstAt + maxDelayMs - now;
    const byMaxDelay = untilMax <= quietMs;
    let delay = Math.max(0, Math.min(quietMs, untilMax));
    const cooling = cooldownUntil.get(path);
    if (cooling !== undefined) {
      if (cooling > now) delay = Math.max(delay, cooling - now);
      else cooldownUntil.delete(path);
    }
    const timer = setTimeout(() => {
      fire(path, byMaxDelay);
    }, delay);
    timer.unref();
    pending.set(path, { firstAt, timer });
  }

  function scheduleRestart(): void {
    if (closed) return;
    attempt += 1;
    const delay = Math.min(backoffMaxMs, backoffInitialMs * 2 ** Math.min(attempt - 1, 20));
    restartTimer = setTimeout(() => void restart(), delay);
    restartTimer.unref();
  }

  function fail(code: WatchErrorCode): void {
    if (closed || state === "degraded") return;
    // A watch that dies right after it started must not reset the backoff.
    if (Date.now() - healthySince >= healthyMs) attempt = 0;
    state = "degraded";
    report(code);
    clearPending();
    generation += 1;
    void deps.source.close().catch(() => undefined);
    scheduleRestart();
  }

  function listenerFor(owner: number): VaultChangeListener {
    // Events of a source that was already replaced are dropped.
    return {
      onNoteChanged: (path) => {
        if (owner === generation) noteChanged(path);
      },
      onRescanNeeded: () => {
        if (owner === generation) requestScan(quietMs, "watcher");
      },
      onFailure: (code) => {
        if (owner === generation) fail(code);
      },
    };
  }

  /** True when the source is now running. A close that raced the start releases what was created. */
  async function begin(): Promise<boolean> {
    generation += 1;
    await deps.source.start(listenerFor(generation));
    if (isClosed()) {
      await deps.source.close().catch(() => undefined);
      return false;
    }
    state = "running";
    healthySince = Date.now();
    return true;
  }

  async function restart(): Promise<void> {
    restartTimer = undefined;
    if (isClosed()) return;
    try {
      if (!(await begin())) return;
    } catch (error) {
      if (isClosed()) return;
      report(watchCodeOf(error));
      await deps.source.close().catch(() => undefined);
      scheduleRestart();
    }
    // Every attempt is followed by a scan, at most one per minimum interval. This is also the
    // fallback when the watch cannot be restarted (inotify limits, network mounts).
    requestScan(0, "watcher");
  }

  function armSafetyNet(): void {
    if (closed) return;
    safetyTimer = setTimeout(() => {
      if (state === "running") requestScan(0, "watcher");
      armSafetyNet();
    }, safetyScanMs);
    safetyTimer.unref();
  }

  async function idle(): Promise<void> {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
  }

  return {
    async start() {
      if (closed) return;
      try {
        await begin();
      } catch (error) {
        if (!isClosed()) {
          state = "degraded";
          report(watchCodeOf(error));
          await deps.source.close().catch(() => undefined);
          scheduleRestart();
        }
      }
      if (isClosed()) return;
      armSafetyNet();
      // Watch first, scan second: a change between the two is seen by one of them.
      requestScan(0, "startup");
    },

    async close() {
      closed = true;
      abort.abort();
      generation += 1;
      clearPending();
      for (const timer of verifyTimers) clearTimeout(timer);
      verifyTimers.clear();
      for (const timer of [scanTimer, restartTimer, safetyTimer]) {
        if (timer !== undefined) clearTimeout(timer);
      }
      scanTimer = undefined;
      restartTimer = undefined;
      safetyTimer = undefined;
      try {
        await deps.source.close();
      } catch {
        report("watch_failed");
      }
      state = "disabled";
      // Bounded: a scan that ignores the abort must not hold the shutdown.
      let waitTimer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, closeWaitMs);
        waitTimer.unref();
      });
      await Promise.race([idle(), limit]);
      clearTimeout(waitTimer);
    },

    state: () => state,
    idle,
  };
}
