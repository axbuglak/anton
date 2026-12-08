import type { IndexNoteOutcome, Indexer, RunOptions } from "./indexer.js";

/** Single-note calls waiting behind a long run. Beyond this the caller must fall back to a scan. */
export const MAX_QUEUED_NOTES = 1000;

export class IndexQueueFullError extends Error {
  readonly code = "queue_full";
  constructor() {
    super("The index queue is full.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
  }
}

/**
 * Runs every call of the wrapped indexer one at a time, in call order. The watcher, the startup
 * scan and a manual reindex all write the same tables: serializing them means a note is never
 * replaced by two runs at once and a scan never interleaves with a single-note update (ADR-0031).
 * A failure of one call does not block the next. A second `indexNote` for a path that is still
 * waiting shares the first call, and more than `MAX_QUEUED_NOTES` waiting calls are refused with
 * `IndexQueueFullError` (the caller then asks for a full scan instead of growing memory).
 */
export function serializeIndexer(indexer: Indexer, maxQueuedNotes = MAX_QUEUED_NOTES): Indexer {
  let tail: Promise<unknown> = Promise.resolve();
  const waiting = new Map<string, Promise<IndexNoteOutcome>>();

  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task, task);
    tail = result.catch(() => undefined);
    return result;
  }

  function indexNote(path: string, options?: RunOptions): Promise<IndexNoteOutcome> {
    const key = `${options?.keepIfGone === true ? "k" : "-"}${options?.force === true ? "f" : "-"}${path}`;
    const existing = waiting.get(key);
    if (existing !== undefined) return existing;
    if (waiting.size >= maxQueuedNotes) return Promise.reject(new IndexQueueFullError());
    const result = exclusive(() => {
      // Started: a later event needs a fresh run, because the file may have changed since.
      waiting.delete(key);
      return indexer.indexNote(path, options);
    });
    waiting.set(key, result);
    return result;
  }

  return {
    indexNote,
    rebuildAll: (options) => exclusive(() => indexer.rebuildAll(options)),
    purgeRemoved: (options) => exclusive(() => indexer.purgeRemoved(options)),
  };
}
