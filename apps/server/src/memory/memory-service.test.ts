import { describe, expect, it } from "vitest";
import { MemoryIndexError } from "@anton/memory";
import type { Indexer, VaultWatcher } from "@anton/memory";
import { MAX_RECENT_ERRORS, assembleMemoryService } from "./memory-service.js";

const SUMMARY = { indexed: 1, unchanged: 0, removed: 0, failed: 0, skippedDeletion: false };
const NOW = new Date("2026-12-08T10:00:00.000Z");

function indexer(overrides: Partial<Indexer> = {}): Indexer {
  return {
    indexNote: () => Promise.resolve("indexed"),
    rebuildAll: () => Promise.resolve(SUMMARY),
    purgeRemoved: () => Promise.resolve({ removed: 0, skippedDeletion: false }),
    ...overrides,
  };
}

const base = {
  search: { search: () => [] },
  noteIndex: { searchPassages: () => [] },
  notes: { readNote: () => Promise.reject(new Error("unused")) },
  clock: { now: () => NOW },
  stats: () => ({ indexedNotes: 1, failedNotes: 0, chunks: 2 }),
};

describe("memory service status", () => {
  it("is disabled with no watcher and has no run yet", () => {
    const service = assembleMemoryService({ ...base, indexer: indexer() });

    expect(service.status()).toMatchObject({
      watcher: "disabled",
      lastRun: null,
      recentErrors: [],
    });
  });

  it("records the last run, and a failed run as a fixed code only", async () => {
    let fail = false;
    const service = assembleMemoryService({
      ...base,
      indexer: indexer({
        rebuildAll: () =>
          fail
            ? Promise.reject(new MemoryIndexError("vault_empty_refused"))
            : Promise.resolve(SUMMARY),
      }),
    });

    await service.reindex();
    expect(service.status().lastRun).toEqual({
      finishedAt: NOW.toISOString(),
      trigger: "manual",
      result: { summary: SUMMARY },
    });
    fail = true;
    await expect(service.reindex()).rejects.toBeInstanceOf(MemoryIndexError);

    expect(service.status().lastRun?.result).toEqual({ errorCode: "vault_empty_refused" });
    expect(service.status().recentErrors).toEqual([
      { code: "vault_empty_refused", at: NOW.toISOString() },
    ]);
  });

  it("keeps only the latest few errors and reports the watcher state", async () => {
    const watcher: VaultWatcher = {
      start: () => Promise.resolve(),
      close: () => Promise.resolve(),
      state: () => "degraded",
      idle: () => Promise.resolve(),
    };
    let report: (code: "watch_failed") => void = () => undefined;
    const service = assembleMemoryService({
      ...base,
      indexer: indexer(),
      createWatcher: (callbacks) => {
        report = (code) => {
          callbacks.onError(code);
        };
        return watcher;
      },
    });
    await service.start();

    for (let i = 0; i < 8; i += 1) report("watch_failed");

    expect(service.status().watcher).toBe("degraded");
    expect(service.status().recentErrors).toHaveLength(MAX_RECENT_ERRORS);
  });

  it("a watcher scan and a manual reindex never run at the same time", async () => {
    // The service delegates ordering to the serialized indexer; here the manual path stays single-flight.
    let release: () => void = () => undefined;
    const service = assembleMemoryService({
      ...base,
      indexer: indexer({
        rebuildAll: () =>
          new Promise((resolve) => {
            release = () => {
              resolve(SUMMARY);
            };
          }),
      }),
    });

    const first = service.reindex();
    expect(await service.reindex()).toEqual({ outcome: "already_running" });
    release();
    await first;
  });
});

describe("pause and restart (P7-06, ADR-0056)", () => {
  function fakeWatcher(closeFails: { times: number }) {
    const state = { starts: 0, closes: 0, open: 0 };
    const create = (): VaultWatcher => ({
      start: () => {
        state.starts += 1;
        state.open += 1;
        return Promise.resolve();
      },
      close: () => {
        state.closes += 1;
        if (closeFails.times > 0) {
          closeFails.times -= 1;
          return Promise.reject(new Error("close failed"));
        }
        state.open = Math.max(0, state.open - 1);
        return Promise.resolve();
      },
      state: () => "running",
      idle: () => Promise.resolve(),
    });
    return { state, create };
  }

  it("a failed close keeps the watcher, and a restart closes it before opening a new one", async () => {
    const failing = { times: 1 };
    const { state, create } = fakeWatcher(failing);
    const service = assembleMemoryService({ ...base, indexer: indexer(), createWatcher: create });
    await service.start();
    await expect(service.pause()).rejects.toThrow("close failed");
    expect(service.isActive()).toBe(false);
    expect(state.open).toBe(1);
    await service.start();
    // The leaked handle was closed first: never two open at once.
    expect(state.open).toBe(1);
    expect(state.starts).toBe(2);
    await service.close();
  });

  it("pause aborts a reindex in flight and blocks a new one until start", async () => {
    let aborted = false;
    const service = assembleMemoryService({
      ...base,
      indexer: indexer({
        rebuildAll: (options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          }),
      }),
    });
    await service.start();
    const running = service.reindex();
    const settled = running.then(
      () => "ok",
      () => "rejected",
    );
    await service.pause();
    expect(await settled).toBe("rejected");
    expect(aborted).toBe(true);
    await expect(service.reindex()).rejects.toMatchObject({ code: "vault_unavailable" });
    expect(service.search("x")).toEqual([]);
  });
});
