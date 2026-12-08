import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultChangeListener, WatchErrorCode } from "./ports.js";
import { createVaultWatcher } from "./vault-watcher.js";
import type { MemoryStatusErrorCode, ScanReason, VaultWatcherDeps } from "./vault-watcher.js";

const QUIET = 100;
const MAX_DELAY = 1000;

interface FakeSource {
  start: (listener: VaultChangeListener) => Promise<void>;
  close: () => Promise<void>;
  listener: VaultChangeListener | undefined;
  starts: number;
  closes: number;
  startFailures: WatchErrorCode[];
}

function fakeSource(): FakeSource {
  const source: FakeSource = {
    listener: undefined,
    starts: 0,
    closes: 0,
    startFailures: [],
    start(listener) {
      source.starts += 1;
      const failure = source.startFailures.shift();
      if (failure !== undefined) {
        return Promise.reject(Object.assign(new Error("x"), { code: failure }));
      }
      source.listener = listener;
      return Promise.resolve();
    },
    close() {
      source.closes += 1;
      source.listener = undefined;
      return Promise.resolve();
    },
  };
  return source;
}

interface Harness {
  source: FakeSource;
  indexed: string[];
  scans: ScanReason[];
  errors: MemoryStatusErrorCode[];
  watcher: ReturnType<typeof createVaultWatcher>;
}

function setup(overrides: Partial<VaultWatcherDeps> = {}): Harness {
  const source = fakeSource();
  const indexed: string[] = [];
  const scans: ScanReason[] = [];
  const errors: MemoryStatusErrorCode[] = [];
  const watcher = createVaultWatcher({
    source,
    indexNote: (path) => {
      indexed.push(path);
      return Promise.resolve();
    },
    scan: (reason) => {
      scans.push(reason);
      return Promise.resolve();
    },
    onError: (code) => errors.push(code),
    quietMs: QUIET,
    maxDelayMs: MAX_DELAY,
    maxPending: 3,
    minScanIntervalMs: 5000,
    safetyScanMs: 600_000,
    healthyMs: 60_000,
    cooldownMs: 3000,
    verifyMs: 200,
    closeWaitMs: 500,
    backoffInitialMs: 1000,
    backoffMaxMs: 4000,
    ...overrides,
  });
  return { source, indexed, scans, errors, watcher };
}

async function started(overrides: Partial<VaultWatcherDeps> = {}): Promise<Harness> {
  const harness = setup(overrides);
  await harness.watcher.start();
  // The startup scan runs immediately.
  await vi.advanceTimersByTimeAsync(0);
  harness.scans.length = 0;
  harness.errors.length = 0;
  // Past the minimum scan interval, so the next scan request is immediate.
  await vi.advanceTimersByTimeAsync(5000);
  return harness;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("event coalescing", () => {
  it("indexes a created, edited or renamed-in note once after the quiet period", async () => {
    const h = await started();

    h.source.listener?.onNoteChanged("a.md");
    await vi.advanceTimersByTimeAsync(QUIET - 1);
    expect(h.indexed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(h.indexed).toEqual(["a.md"]);
    await h.watcher.close();
  });

  it("collapses a burst for one path into one call and keeps other paths apart", async () => {
    const h = await started();

    for (let i = 0; i < 20; i += 1) {
      h.source.listener?.onNoteChanged("a.md");
      await vi.advanceTimersByTimeAsync(QUIET / 2);
    }
    h.source.listener?.onNoteChanged("b.md");
    await vi.advanceTimersByTimeAsync(QUIET);

    expect(h.indexed.filter((p) => p === "a.md")).toHaveLength(1);
    expect(h.indexed).toContain("b.md");
    await h.watcher.close();
  });

  it("indexes a constantly written note after the maximum delay", async () => {
    const h = await started();

    // An event every 50 ms never leaves a 100 ms quiet period.
    for (let elapsed = 0; elapsed < MAX_DELAY + 200; elapsed += 50) {
      h.source.listener?.onNoteChanged("busy.md");
      await vi.advanceTimersByTimeAsync(50);
    }

    expect(h.indexed.length).toBeGreaterThanOrEqual(1);
    expect(h.indexed[0]).toBe("busy.md");
    await h.watcher.close();
  });

  it("treats a rename as an event for the old and the new path", async () => {
    const h = await started();

    h.source.listener?.onNoteChanged("old.md");
    h.source.listener?.onNoteChanged("new.md");
    await vi.advanceTimersByTimeAsync(QUIET);

    expect(h.indexed.sort()).toEqual(["new.md", "old.md"]);
    await h.watcher.close();
  });

  it("reports an index failure with a fixed code and keeps going", async () => {
    const h = await started({
      indexNote: () => Promise.reject(new Error("secret/path/note.md")),
    });

    h.source.listener?.onNoteChanged("a.md");
    await vi.advanceTimersByTimeAsync(QUIET);

    expect(h.errors).toEqual(["index_failed"]);
    expect(JSON.stringify(h.errors)).not.toContain("secret");
    await h.watcher.close();
  });
});

describe("full scans", () => {
  it("runs a startup scan after the watch is on", async () => {
    const h = setup();

    await h.watcher.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.source.starts).toBe(1);
    expect(h.scans).toEqual(["startup"]);
    await h.watcher.close();
  });

  it("falls back to one scan when more distinct notes are pending than the bound", async () => {
    const h = await started();

    for (const name of ["a", "b", "c", "d", "e"]) {
      h.source.listener?.onNoteChanged(`${name}.md`);
    }
    await vi.advanceTimersByTimeAsync(QUIET * 2);

    expect(h.scans).toEqual(["watcher"]);
    expect(h.indexed).toEqual([]);
    await h.watcher.close();
  });

  it("scans when the source asks for it, once for many requests", async () => {
    const h = await started();

    h.source.listener?.onRescanNeeded();
    h.source.listener?.onRescanNeeded();
    await vi.advanceTimersByTimeAsync(QUIET);

    expect(h.scans).toEqual(["watcher"]);
    await h.watcher.close();
  });

  it("reports a failing scan as scan_failed and stays alive", async () => {
    const h = await started({ scan: () => Promise.reject(new Error("/private/vault")) });

    h.source.listener?.onRescanNeeded();
    await vi.advanceTimersByTimeAsync(QUIET);

    expect(h.errors).toEqual(["scan_failed"]);
    expect(h.watcher.state()).toBe("running");
    await h.watcher.close();
  });
});

describe("failure and backoff", () => {
  it("marks degraded on a source failure, restarts with capped exponential backoff, then recovers", async () => {
    const h = await started();
    h.source.startFailures.push("watch_failed", "watch_failed", "watch_failed");

    h.source.listener?.onFailure("watch_failed");
    expect(h.watcher.state()).toBe("degraded");
    const startsBefore = h.source.starts;

    await vi.advanceTimersByTimeAsync(999);
    expect(h.source.starts).toBe(startsBefore);
    await vi.advanceTimersByTimeAsync(1); // attempt 1 after 1000 ms: fails
    expect(h.source.starts).toBe(startsBefore + 1);
    await vi.advanceTimersByTimeAsync(2000); // attempt 2: fails
    expect(h.source.starts).toBe(startsBefore + 2);
    await vi.advanceTimersByTimeAsync(4000); // attempt 3 at the 4000 cap: fails
    expect(h.source.starts).toBe(startsBefore + 3);
    await vi.advanceTimersByTimeAsync(4000); // capped, not 8000: succeeds
    expect(h.source.starts).toBe(startsBefore + 4);

    expect(h.watcher.state()).toBe("running");
    expect(h.scans.length).toBeGreaterThan(0); // every attempt is followed by a repair scan
    await h.watcher.close();
  });

  it("degrades instead of throwing when the watch cannot start (inotify limit)", async () => {
    const h = setup();
    h.source.startFailures.push("watch_limit");

    await expect(h.watcher.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.watcher.state()).toBe("degraded");
    expect(h.errors).toEqual(["watch_limit"]);
    expect(h.scans).toEqual(["startup"]);
    await h.watcher.close();
  });

  it("ignores events of a source that was already replaced", async () => {
    const h = await started();
    const old = h.source.listener;

    old?.onFailure("watch_failed");
    old?.onNoteChanged("late.md");
    await vi.advanceTimersByTimeAsync(QUIET);

    expect(h.indexed).toEqual([]);
    await h.watcher.close();
  });
});

describe("shutdown", () => {
  it("closes the source, drops pending work and never restarts", async () => {
    const h = await started();
    h.source.listener?.onNoteChanged("a.md");
    h.source.listener?.onFailure("watch_failed");

    await h.watcher.close();
    const closes = h.source.closes;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(h.indexed).toEqual([]);
    expect(h.source.starts).toBe(1);
    expect(h.source.closes).toBe(closes);
    expect(h.watcher.state()).toBe("disabled");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for work already running", async () => {
    let release: () => void = () => undefined;
    const h = await started({
      indexNote: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    h.source.listener?.onNoteChanged("a.md");
    await vi.advanceTimersByTimeAsync(QUIET);

    let closed = false;
    const closing = h.watcher.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(closed).toBe(false);
    release();
    await closing;
    expect(closed).toBe(true);
  });
});

describe("rate limits and safety nets", () => {
  it("many rescan requests produce at most one scan per minimum interval", async () => {
    const h = await started();

    for (let i = 0; i < 100; i += 1) {
      h.source.listener?.onRescanNeeded();
      await vi.advanceTimersByTimeAsync(40);
    }
    // 4 seconds passed: the first scan was immediate, the rest wait for the interval.
    expect(h.scans).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.scans).toHaveLength(2);
    await h.watcher.close();
  });

  it("a watch that dies at once keeps growing the backoff up to the cap", async () => {
    const h = await started({ healthyMs: 60_000 });
    h.source.startFailures.push(...Array<WatchErrorCode>(6).fill("watch_failed"));
    h.source.listener?.onFailure("watch_failed");
    const base = h.source.starts;

    const delays = [1000, 2000, 4000, 4000, 4000];
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(h.source.starts).toBe(base + index);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.source.starts).toBe(base + index + 1);
    }
    await h.watcher.close();
  });

  it("does not reset the backoff when a restarted watch fails again within the healthy window", async () => {
    const h = await started();
    h.source.listener?.onFailure("watch_failed");
    await vi.advanceTimersByTimeAsync(1000); // restart succeeds
    const base = h.source.starts;
    h.source.listener?.onFailure("watch_failed"); // dies right away

    await vi.advanceTimersByTimeAsync(1999);
    expect(h.source.starts).toBe(base);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.source.starts).toBe(base + 1);
    await h.watcher.close();
  });

  it("re-indexes a continuously written note at most once per cool-down", async () => {
    const h = await started();

    for (let elapsed = 0; elapsed < 25_000; elapsed += 50) {
      h.source.listener?.onNoteChanged("busy.md");
      await vi.advanceTimersByTimeAsync(50);
    }

    // First fire at the 1 s maximum delay, the next not before the 3 s cool-down.
    expect(h.indexed.length).toBeGreaterThanOrEqual(2);
    expect(h.indexed.length).toBeLessThanOrEqual(Math.ceil(25_000 / 3000) + 1);
    await h.watcher.close();
  });

  it("indexes a constantly written note at the maximum delay, not before", async () => {
    const calls: number[] = [];
    const h = await started({
      indexNote: () => {
        calls.push(Date.now());
        return Promise.resolve();
      },
    });
    const t0 = Date.now();

    for (let elapsed = 0; elapsed < MAX_DELAY + 200; elapsed += 50) {
      h.source.listener?.onNoteChanged("busy.md");
      await vi.advanceTimersByTimeAsync(50);
    }

    expect(calls[0]).toBeGreaterThanOrEqual(t0 + MAX_DELAY - 100);
    expect(calls[0]).toBeLessThanOrEqual(t0 + MAX_DELAY + 100);
    await h.watcher.close();
  });

  it("runs a safety-net scan while running, rate limited", async () => {
    const h = await started();

    await vi.advanceTimersByTimeAsync(600_000);

    expect(h.scans).toEqual(["watcher"]);
    await h.watcher.close();
  });

  it("does not queue per-note work while a scan runs, but asks for one trailing scan", async () => {
    let release: () => void = () => undefined;
    const h = await started({
      scan: (reason) => {
        h.scans.push(reason);
        // Only the second scan (after the startup scan) is held.
        if (h.scans.length !== 2) return Promise.resolve();
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    h.scans.length = 1; // the startup scan counts as the first
    h.source.listener?.onRescanNeeded();
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(h.scans).toHaveLength(2);

    h.source.listener?.onNoteChanged("a.md");
    h.source.listener?.onNoteChanged("b.md");
    await vi.advanceTimersByTimeAsync(QUIET * 2);
    expect(h.indexed).toEqual([]);
    release();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(h.scans).toHaveLength(3);
    await h.watcher.close();
  });
});

describe("atomic save and removal verification", () => {
  it("keeps a note that looked gone, and removes it only when the second check fails too", async () => {
    const calls: { path: string; keepIfGone: boolean }[] = [];
    let gone = true;
    const h = await started({
      indexNote: (path, options) => {
        calls.push({ path, ...options });
        return Promise.resolve(options.keepIfGone && gone ? "missing" : "indexed");
      },
    });

    // temp-then-rename caught halfway: first check says gone, the rename lands, second check finds it
    h.source.listener?.onNoteChanged("n.md");
    await vi.advanceTimersByTimeAsync(QUIET);
    gone = false;
    h.source.listener?.onNoteChanged("n.md");
    await vi.advanceTimersByTimeAsync(300);
    // still gone: the verification removes it
    h.source.listener?.onNoteChanged("m.md");
    gone = true;
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(calls.filter((c) => c.path === "m.md")).toEqual([{ path: "m.md", keepIfGone: true }]);
    await vi.advanceTimersByTimeAsync(300);

    expect(calls.filter((c) => c.path === "m.md").at(-1)).toEqual({
      path: "m.md",
      keepIfGone: false,
    });
    await h.watcher.close();
  });
});

describe("close racing start and restart", () => {
  it("closes a watch whose start finished after close()", async () => {
    const h = setup();
    let finish: () => void = () => undefined;
    let open = 0;
    h.source.start = (listener) => {
      h.source.listener = listener;
      return new Promise<void>((resolve) => {
        finish = () => {
          open += 1;
          resolve();
        };
      });
    };
    h.source.close = () => {
      open = 0;
      h.source.closes += 1;
      return Promise.resolve();
    };

    const starting = h.watcher.start();
    const closing = h.watcher.close();
    finish();
    await Promise.all([starting, closing]);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(open).toBe(0);
    expect(h.watcher.state()).toBe("disabled");
    expect(h.scans).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("start after close is a no-op", async () => {
    const h = setup();
    await h.watcher.close();

    await h.watcher.start();

    expect(h.source.starts).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes during a pending restart without leaving timers", async () => {
    const h = await started();
    h.source.listener?.onFailure("watch_failed");

    await h.watcher.close();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(h.source.starts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops waiting for a scan that ignores the abort after the bounded wait", async () => {
    const h = await started({ scan: () => new Promise<void>(() => undefined) });
    h.source.listener?.onRescanNeeded();
    await vi.advanceTimersByTimeAsync(QUIET);

    let closed = false;
    void h.watcher.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2);

    expect(closed).toBe(true);
  });
});
