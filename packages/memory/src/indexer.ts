import {
  MAX_INDEXED_PATH_CHARS,
  MAX_INDEXED_TITLE_CHARS,
  type NoteIndexErrorCode,
  type NoteIndexStore,
} from "@anton/domain";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { MemoryIndexError } from "./errors.js";
import {
  NoteSourceError,
  type NoteAnalyzer,
  type NoteListResult,
  type NoteSource,
} from "./ports.js";

/** One run holds the whole listing in memory and visits every note, so it stops somewhere. */
export const DEFAULT_MAX_NOTES_PER_RUN = 50_000;

/**
 * Version of what turns a note into index rows: the analyzer output, the chunk options and the
 * tokenizer settings of migration 0004. BUMP IT whenever one of them changes: notes indexed under
 * another version count as changed and are re-indexed (ADR-0030).
 */
export const INDEX_VERSION = 1;

/** `missing` only with `keepIfGone`: the note could not be read as gone and its row was left alone. */
export type IndexNoteOutcome = "indexed" | "unchanged" | "removed" | "failed" | "missing";

/** A run that would remove more than this share of the indexed notes (and at least the minimum) skips its deletion pass. */
export const SHRINK_GUARD_RATIO = 0.5;
export const SHRINK_GUARD_MIN_NOTES = 20;

/** Counts only: never a path, a title or note text. */
export interface IndexSummary {
  readonly indexed: number;
  readonly unchanged: number;
  readonly removed: number;
  readonly failed: number;
  /** True when the deletion pass was skipped because a directory could not be read. */
  readonly skippedDeletion: boolean;
}

export interface RunOptions {
  /**
   * Re-index every note even when its hash and version match, and allow an empty listing to empty
   * the index. For a deliberately emptied vault or after a manual change of the index.
   */
  readonly force?: boolean;
  /**
   * For `indexNote`: a note that cannot be read as not found or not readable is NOT removed, the
   * outcome is `missing`. A watcher uses it so an atomic save (temp file, rename) that is caught
   * halfway does not delete the row; it verifies again later.
   */
  readonly keepIfGone?: boolean;
  /** Stops `rebuildAll` between notes (shutdown). The deletion pass is skipped then. */
  readonly signal?: AbortSignal;
}

export interface Indexer {
  /** Indexes one note. Per-note problems are recorded and returned as `failed`, not thrown. */
  indexNote(path: string, options?: RunOptions): Promise<IndexNoteOutcome>;
  /**
   * Brings the index in line with the vault. A bad note is recorded and the run goes on, also when
   * the store itself fails for it. Throws `MemoryIndexError` only before anything is changed: a
   * failed listing, and an empty listing while the index has notes (unless `force`), so an
   * unmounted vault never empties the index. If a directory could not be read the deletion pass is
   * skipped (`skippedDeletion`). So is a deletion pass that would remove more than half of the
   * index (at least 20 notes) unless `force`: a half-mounted vault must not purge.
   */
  rebuildAll(options?: RunOptions): Promise<IndexSummary>;
  /** Removes index rows of notes the vault no longer lists (deleted, moved, newly excluded). Same safety rules. */
  purgeRemoved(options?: RunOptions): Promise<{ removed: number; skippedDeletion: boolean }>;
}

export interface IndexerDeps {
  readonly source: NoteSource;
  readonly analyzer: NoteAnalyzer;
  readonly store: NoteIndexStore;
  readonly maxNotesPerRun?: number;
  /** Lets other requests run between notes. Injectable for tests. */
  readonly yieldControl?: () => Promise<void>;
}

const UNKNOWN_MTIME = "1970-01-01T00:00:00.000Z";

// Permanent: the note left the readable part of the vault, so it leaves the index too.
const GONE_CODES: ReadonlySet<string> = new Set(["not_found", "not_readable"]);

function failureCodeOf(error: unknown): NoteIndexErrorCode {
  return error instanceof NoteSourceError && error.code === "too_large"
    ? "too_large"
    : "read_failed";
}

function trimTitle(title: string | null): string | null {
  if (title === null) return null;
  const trimmed = Array.from(title.trim()).slice(0, MAX_INDEXED_TITLE_CHARS).join("");
  return trimmed === "" ? null : trimmed;
}

// A time the store's CHECK would refuse (year outside 0-9999, not an ISO string) becomes the epoch.
function safeMtime(value: string): string {
  const time = new Date(value);
  // `\d{4}` also excludes the extended-year forms (+275760-...) that SQLite's date functions refuse.
  return /^\d{4}-/.test(value) && !Number.isNaN(time.getTime()) && time.toISOString() === value
    ? value
    : UNKNOWN_MTIME;
}

export function createIndexer(deps: IndexerDeps): Indexer {
  const { source, analyzer, store } = deps;
  const maxNotes = deps.maxNotesPerRun ?? DEFAULT_MAX_NOTES_PER_RUN;
  const yieldControl = deps.yieldControl ?? (() => yieldToEventLoop());

  // Records a failure without ever throwing: if even that fails, the note is only counted.
  // A transient error keeps the older chunks of an indexed note (stale beats gone).
  function tryRecordFailure(
    path: string,
    mtime: string,
    errorCode: NoteIndexErrorCode,
    keepChunks: boolean,
  ): void {
    try {
      store.recordFailure({ path, mtime: safeMtime(mtime), errorCode, keepChunks });
    } catch {
      // Dropped on purpose: the error could quote a path or note text.
    }
  }

  async function indexNote(path: string, options: RunOptions = {}): Promise<IndexNoteOutcome> {
    if (path.length === 0 || path.length > MAX_INDEXED_PATH_CHARS) {
      return "failed";
    }
    let note;
    try {
      note = await source.read(path);
    } catch (error) {
      return recordReadError(path, error, options.keepIfGone === true);
    }

    let analyzed;
    try {
      analyzed = analyzer.analyze(path, note.content);
    } catch {
      // The error is dropped on purpose: it could quote note text.
      tryRecordFailure(path, note.modifiedAt, "analysis_failed", false);
      return "failed";
    }

    const mtime = safeMtime(note.modifiedAt);
    try {
      const existing = store.get(path);
      if (
        options.force !== true &&
        existing?.status === "indexed" &&
        existing.contentHash === analyzed.contentHash &&
        existing.indexVersion === INDEX_VERSION
      ) {
        if (existing.mtime !== mtime || existing.errorCode !== null) {
          // A stale marker from an earlier transient failure is cleared by a clean replace.
          if (existing.errorCode === null) {
            store.touch(path, mtime);
          } else {
            replace(path, analyzed, mtime);
          }
        }
        return "unchanged";
      }
      replace(path, analyzed, mtime);
      return "indexed";
    } catch {
      tryRecordFailure(path, mtime, "store_failed", true);
      return "failed";
    }
  }

  function replace(
    path: string,
    analyzed: ReturnType<NoteAnalyzer["analyze"]>,
    mtime: string,
  ): void {
    store.replaceNote({
      path,
      contentHash: analyzed.contentHash,
      title: trimTitle(analyzed.title),
      mtime,
      indexVersion: INDEX_VERSION,
      chunks: analyzed.chunks,
    });
  }

  function recordReadError(path: string, error: unknown, keepIfGone: boolean): IndexNoteOutcome {
    try {
      if (error instanceof NoteSourceError && GONE_CODES.has(error.code)) {
        if (keepIfGone) return "missing";
        store.removeNote(path);
        return "removed";
      }
    } catch {
      return "failed";
    }
    const code = failureCodeOf(error);
    // Permanent for this content: an over-size note cannot be searched, so its chunks go.
    tryRecordFailure(path, UNKNOWN_MTIME, code, code !== "too_large");
    return "failed";
  }

  async function listNotes(options: RunOptions): Promise<NoteListResult> {
    let result: NoteListResult;
    try {
      result = await source.list();
    } catch (error) {
      throw toRunError(error);
    }
    if (result.notes.length > maxNotes) {
      throw new MemoryIndexError("too_many_notes");
    }
    // An unmounted or unsynced vault lists as an empty directory: never let that empty the index.
    if (result.notes.length === 0 && options.force !== true && store.list().length > 0) {
      throw new MemoryIndexError("vault_empty_refused");
    }
    return result;
  }

  function deletionPass(
    listing: NoteListResult,
    options: RunOptions,
  ): { removed: number; skippedDeletion: boolean } {
    if (listing.incomplete) {
      return { removed: 0, skippedDeletion: true };
    }
    const present = new Set(listing.notes.map((note) => note.path));
    const records = store.list();
    const gone = records.filter((record) => !present.has(record.path));
    // A vault that is half mounted or half synced lists fewer notes without any error.
    if (
      options.force !== true &&
      gone.length >= SHRINK_GUARD_MIN_NOTES &&
      gone.length > records.length * SHRINK_GUARD_RATIO
    ) {
      return { removed: 0, skippedDeletion: true };
    }
    let removed = 0;
    for (const record of gone) {
      try {
        if (store.removeNote(record.path)) removed += 1;
      } catch {
        // One undeletable row must not stop the others.
      }
    }
    return { removed, skippedDeletion: false };
  }

  return {
    indexNote,

    async rebuildAll(options = {}) {
      const listing = await listNotes(options);
      const counts = { indexed: 0, unchanged: 0, removed: 0, failed: 0 };
      for (const note of listing.notes) {
        if (options.signal?.aborted === true) {
          return { ...counts, skippedDeletion: true };
        }
        const outcome = await indexNote(note.path, options);
        counts[outcome === "missing" ? "failed" : outcome] += 1;
        await yieldControl();
      }
      const purge = deletionPass(listing, options);
      return {
        ...counts,
        removed: counts.removed + purge.removed,
        skippedDeletion: purge.skippedDeletion,
      };
    },

    async purgeRemoved(options = {}) {
      return deletionPass(await listNotes(options), options);
    },
  };
}

function toRunError(error: unknown): MemoryIndexError {
  if (error instanceof NoteSourceError) {
    switch (error.code) {
      case "too_many_notes":
        return new MemoryIndexError("too_many_notes");
      case "too_deep":
        return new MemoryIndexError("too_deep");
      case "unavailable":
        return new MemoryIndexError("vault_unavailable");
      default:
        return new MemoryIndexError("listing_failed");
    }
  }
  return new MemoryIndexError("listing_failed");
}
