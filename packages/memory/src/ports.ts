import type { IndexedChunk } from "@anton/domain";

// Ports owned by `memory`. The memory package may import only `domain` and `database`, so it cannot
// see `integrations/obsidian`. `apps/server` adapts the vault reader and the note parser to these
// two small interfaces (ADR-0030). They are the whole surface the indexer needs.

export const NOTE_SOURCE_ERROR_CODES = [
  "not_found",
  "not_readable",
  "too_large",
  "too_many_notes",
  "too_deep",
  "unavailable",
  "read_failed",
] as const;
export type NoteSourceErrorCode = (typeof NOTE_SOURCE_ERROR_CODES)[number];

// Fixed text only: a path, a note name or an OS message never ends up in an error.
const FIXED_MESSAGES: Record<NoteSourceErrorCode, string> = {
  not_found: "The note does not exist.",
  not_readable: "The note is not in a readable part of the vault.",
  too_large: "The note is larger than the allowed size.",
  too_many_notes: "The vault has more notes than the listing limit.",
  too_deep: "The vault has folders nested deeper than the listing limit.",
  unavailable: "The vault is not available.",
  read_failed: "The note could not be read.",
};

export class NoteSourceError extends Error {
  readonly code: NoteSourceErrorCode;

  constructor(code: NoteSourceErrorCode) {
    super(FIXED_MESSAGES[code]);
    // Not enumerable, so an error has no own properties beyond its documented fields.
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

export interface NoteListResult {
  readonly notes: readonly NoteListing[];
  /** True when a directory could not be read, so a note missing from `notes` may still exist. */
  readonly incomplete: boolean;
}

export interface NoteListing {
  /** Vault-relative, `/` separated. */
  readonly path: string;
  /** UTC ISO string. */
  readonly modifiedAt: string;
}

export interface NoteText extends NoteListing {
  /** Untrusted. Never log it. */
  readonly content: string;
}

/**
 * Where notes come from. An implementation yields only notes the vault policy allows, and throws
 * `NoteSourceError` (never a raw error with a path in it).
 */
export interface NoteSource {
  /** Sorted by path. Never reads note bodies. */
  list(): Promise<NoteListResult>;
  read(path: string): Promise<NoteText>;
}

export interface AnalyzedNote {
  /** sha256 hex of the note text: the change detector. */
  readonly contentHash: string;
  readonly title: string | null;
  readonly chunks: readonly IndexedChunk[];
}

/** Turns note text into chunks. Pure and synchronous. May throw: the indexer records `analysis_failed`. */
export interface NoteAnalyzer {
  analyze(path: string, text: string): AnalyzedNote;
}
