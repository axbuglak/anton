export const MEMORY_INDEX_ERROR_CODES = [
  "vault_unavailable",
  "too_many_notes",
  "too_deep",
  "listing_failed",
  "vault_empty_refused",
] as const;
export type MemoryIndexErrorCode = (typeof MEMORY_INDEX_ERROR_CODES)[number];

const FIXED_MESSAGES: Record<MemoryIndexErrorCode, string> = {
  vault_unavailable: "The vault is not available.",
  too_many_notes: "The vault has more notes than one indexing run may handle.",
  too_deep: "The vault has folders nested deeper than the listing limit.",
  listing_failed: "The vault could not be listed.",
  vault_empty_refused:
    "The vault lists no notes but the index has some. Nothing was removed: use a forced rebuild if this is intended.",
};

/** A whole indexing run could not start. Per-note problems are recorded, not thrown. */
export class MemoryIndexError extends Error {
  readonly code: MemoryIndexErrorCode;

  constructor(code: MemoryIndexErrorCode) {
    super(FIXED_MESSAGES[code]);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}
