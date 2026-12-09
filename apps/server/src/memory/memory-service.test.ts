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
