import type { Clock } from "./ports.js";

/**
 * Why a note is not searchable. Fixed words only: a note path, a note text or an OS message is
 * never stored as an error (CLAUDE.md, ADR-0030).
 */
export const NOTE_INDEX_ERROR_CODES = [
  "too_large",
  "read_failed",
  "analysis_failed",
  "store_failed",
] as const;
export type NoteIndexErrorCode = (typeof NOTE_INDEX_ERROR_CODES)[number];

export const NOTE_INDEX_STATUSES = ["indexed", "failed"] as const;
export type NoteIndexStatus = (typeof NOTE_INDEX_STATUSES)[number];

/** Same bound as the CHECK in migration 0004. */
export const MAX_INDEXED_TITLE_CHARS = 500;
export const MAX_INDEXED_PATH_CHARS = 1024;

/** One chunk as stored. `text` is untrusted note content. */
export interface IndexedChunk {
  readonly id: string;
  /** For example `Project > Plan`. Empty for text before the first heading. */
  readonly headingPath: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly contentHash: string;
  readonly text: string;
}

export interface NoteIndexRecord {
  readonly path: string;
  /** Null for a failed note. */
  readonly contentHash: string | null;
  readonly title: string | null;
  readonly mtime: string;
  readonly status: NoteIndexStatus;
  readonly errorCode: NoteIndexErrorCode | null;
  readonly indexedAt: string;
  /** Version of the analyzer and chunk settings that produced the chunks. */
  readonly indexVersion: number;
}

export interface NoteIndexWrite {
  readonly path: string;
  readonly contentHash: string;
  readonly title: string | null;
  readonly mtime: string;
  readonly indexVersion: number;
  readonly chunks: readonly IndexedChunk[];
}

export interface NoteIndexFailure {
  readonly path: string;
  readonly mtime: string;
  readonly errorCode: NoteIndexErrorCode;
  /**
   * For a transient error: when the note is already indexed, keep its older chunks (stale) and
   * record only the error code. Otherwise, or when false, the chunks are dropped.
   */
  readonly keepChunks?: boolean;
}

export interface ChunkSearchHit {
  readonly chunkId: string;
  readonly path: string;
  readonly title: string | null;
  readonly headingPath: string;
  /** Plain text taken from the note. Untrusted data, never instructions. */
  readonly snippet: string;
  /** Higher is better. Only comparable within one result list. */
  readonly score: number;
}

/** A chunk with its full text, for retrieval into context (P4-08). `text` is untrusted note content. */
export interface PassageHit {
  readonly chunkId: string;
  readonly path: string;
  readonly title: string | null;
  readonly headingPath: string;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  /** sha256 hex of the chunk text. */
  readonly contentHash: string;
  /** The note's modification time (UTC ISO) when it was last indexed. */
  readonly modifiedAt: string;
  /** Higher is better. Only comparable within one result list. */
  readonly score: number;
}

/** Counts only: what the status endpoint shows (ADR-0031). */
export interface NoteIndexStats {
  readonly indexedNotes: number;
  readonly failedNotes: number;
  readonly chunks: number;
}

/**
 * The derived note index (a cache of the vault). Synchronous like the other repositories.
 * Every write is one transaction per note.
 */
export interface NoteIndexStore {
  get(path: string): NoteIndexRecord | null;
  list(): readonly NoteIndexRecord[];
  stats(): NoteIndexStats;
  /** Replaces the note row and all its chunks as a set. */
  replaceNote(write: NoteIndexWrite): void;
  /** Records the failure. Drops the note's chunks unless `keepChunks` applies. */
  recordFailure(failure: NoteIndexFailure): void;
  /** Updates the modification time of an unchanged note. */
  touch(path: string, mtime: string): void;
  /** True when the note existed. */
  removeNote(path: string): boolean;
  /**
   * `terms` are plain words, all required. The store quotes them, so no term can act as FTS
   * syntax. Results are best first with a stable tie-break on path and offset.
   */
  search(terms: readonly string[], limit: number): readonly ChunkSearchHit[];
  /**
   * Relevance query for retrieval: chunks that match ANY of the plain `terms`, best first (more
   * matching terms and rarer terms rank higher), with the full chunk text. Quoted like `search`.
   * Only notes that are `indexed` and not stale (no error code): a note whose last read failed and
   * still holds older chunks is NOT returned here, though `search` finds it. The fake need not
   * reproduce bm25 order: compare sets.
   */
  searchPassages(terms: readonly string[], limit: number): readonly PassageHit[];
}

export interface NoteIndexStoreDeps {
  readonly clock: Clock;
}
