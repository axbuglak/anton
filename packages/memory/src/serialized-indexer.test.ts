import { describe, expect, it } from "vitest";
import type { Indexer } from "./indexer.js";
import { IndexQueueFullError, serializeIndexer } from "./serialized-indexer.js";

const SUMMARY = { indexed: 0, unchanged: 0, removed: 0, failed: 0, skippedDeletion: false };

describe("serializeIndexer", () => {
  it("never runs two calls at once and keeps call order", async () => {
    let active = 0;
    let maxActive = 0;
    const log: string[] = [];
    const work = async (name: string): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      log.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`end ${name}`);
      active -= 1;
    };
    const inner: Indexer = {
      indexNote: async (path) => {
        await work(path);
        return "indexed";
      },
      rebuildAll: async () => {
        await work("scan");
        return SUMMARY;
      },
      purgeRemoved: () => Promise.resolve({ removed: 0, skippedDeletion: false }),
    };
    const indexer = serializeIndexer(inner);

    await Promise.all([indexer.indexNote("a"), indexer.rebuildAll(), indexer.indexNote("b")]);

    expect(maxActive).toBe(1);
    expect(log).toEqual(["start a", "end a", "start scan", "end scan", "start b", "end b"]);
  });

  it("keeps going after a call fails and still reports that failure", async () => {
    let fail = true;
    const indexer = serializeIndexer({
      indexNote: () => Promise.resolve("indexed"),
      rebuildAll: () => (fail ? Promise.reject(new Error("boom")) : Promise.resolve(SUMMARY)),
      purgeRemoved: () => Promise.resolve({ removed: 0, skippedDeletion: false }),
    });

    const first = indexer.rebuildAll();
    const second = indexer.indexNote("a");
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("indexed");
    fail = false;
    await expect(indexer.rebuildAll()).resolves.toEqual(SUMMARY);
  });

  it("does not lose a second event for a note that is already being indexed", async () => {
    const seen: string[] = [];
    let release: () => void = () => undefined;
    const indexer = serializeIndexer({
      indexNote: async (path) => {
        seen.push(path);
        if (seen.length === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return "indexed";
      },
      rebuildAll: () => Promise.resolve(SUMMARY),
      purgeRemoved: () => Promise.resolve({ removed: 0, skippedDeletion: false }),
    });

    const first = indexer.indexNote("a.md");
    await Promise.resolve();
    const second = indexer.indexNote("a.md"); // arrives while the first runs: a new run
    const third = indexer.indexNote("a.md"); // shares the waiting second
    release();
    await Promise.all([first, second, third]);

    expect(seen).toEqual(["a.md", "a.md"]);
  });

  it("refuses more waiting notes than the cap", async () => {
    const indexer = serializeIndexer(
      {
        indexNote: () => new Promise(() => undefined),
        rebuildAll: () => Promise.resolve(SUMMARY),
        purgeRemoved: () => Promise.resolve({ removed: 0, skippedDeletion: false }),
      },
      2,
    );
    void indexer.indexNote("a.md");
    void indexer.indexNote("b.md");

    await expect(indexer.indexNote("c.md")).rejects.toBeInstanceOf(IndexQueueFullError);
  });
});
