import { MAX_MEMORY_RECORD_CONTENT_CHARS, MIN_MEMORY_RECORD_CONTENT_CHARS } from "@anton/shared";

const WHITESPACE_RUN = /\s+/gu;
// Control, format (bidi, zero-width), surrogate and private-use characters: the same classes the
// server refuses, so an edit is stopped before a request instead of after one.
const FORBIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}]/u;

export const MEMORY_TEXT_HELP = `Use ${String(MIN_MEMORY_RECORD_CONTENT_CHARS)} to ${String(MAX_MEMORY_RECORD_CONTENT_CHARS)} characters, with no control or invisible characters.`;

export type DraftCheck =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

/**
 * Mirrors the server rule (NFC, collapsed whitespace, length in code points) as a convenience.
 * The server stays the authority: its answer is shown whenever it disagrees.
 */
export function checkMemoryDraft(raw: string): DraftCheck {
  const value = raw.normalize("NFC").replace(WHITESPACE_RUN, " ").trim();
  const length = Array.from(value).length;
  if (length < MIN_MEMORY_RECORD_CONTENT_CHARS || length > MAX_MEMORY_RECORD_CONTENT_CHARS) {
    return { ok: false, message: MEMORY_TEXT_HELP };
  }
  if (FORBIDDEN_CHARACTERS.test(value)) return { ok: false, message: MEMORY_TEXT_HELP };
  return { ok: true, value };
}
