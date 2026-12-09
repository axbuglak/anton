import { IGNORED_NAME_SOURCES } from "./ignored-names.js";
import { VaultError } from "./vault-errors.js";

/** Longest file name stem in UTF-8 bytes. 255 is the usual limit; the rest leaves room for ".md" and a numeric suffix. */
export const MAX_NOTE_STEM_BYTES = 120;
export const FALLBACK_NOTE_STEM = "Untitled";

// Replaced, not removed, so "a/b" stays readable as "a-b". `%` is included because a name with an
// encoded separator ("%2f") is refused by the path parser on every later read (ADR-0028). `# ^ [ ]`
// break Obsidian links, and the rest is illegal on Windows, where a synced vault may end up.
const REPLACED_CHARACTERS = /[\\/:*?"<>|#^[\]%]/g;
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/gu;
// Format characters carry the bidi controls (RTL override), zero-width and BOM characters: they
// make one name look like another. Lone surrogates and private-use code points are never wanted.
const INVISIBLE_CHARACTERS = /[\p{Cf}\p{Cs}\p{Co}]/gu;
const WHITESPACE_RUN = /\s+/g;
const LEADING_DOTS_AND_SPACES = /^[.\s]+/;
const TRAILING_DOTS_AND_SPACES = /[.\s]+$/;
const WINDOWS_RESERVED = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, index) => `COM${String(index + 1)}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${String(index + 1)}`),
]);

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Text that encodes to UTF-8 without losing anything (lib ES2023 has no `toWellFormed`). */
export function toWellFormedText(text: string): string {
  return text.replace(LONE_SURROGATE, "\ufffd");
}

/** Compared form of a file or folder name: macOS is case-insensitive and mixes NFC and NFD. */
export function foldName(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function capBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let kept = "";
  // Iterating by code point never cuts a surrogate pair.
  for (const character of text) {
    bytes += Buffer.byteLength(character, "utf8");
    if (bytes > maxBytes) break;
    kept += character;
  }
  return kept;
}

/**
 * A safe file name stem (no extension) for an untrusted title: NFC, no path separators, no `..`,
 * no hidden-file dot, no trailing dot or space, no control or bidi characters, no Windows
 * reserved name, at most `MAX_NOTE_STEM_BYTES` bytes. Never empty. Pure.
 */
export function sanitizeNoteStem(title: string): string {
  let stem = title;
  // NFC again after every step that removes or joins characters ("e" + U+200D + U+0301 only
  // composes once the invisible character is gone). A few rounds reach a fixed point.
  for (let round = 0; round < 4; round += 1) {
    const next = sanitizeOnce(stem);
    if (next === stem) break;
    stem = next;
  }
  return stem === "" ? FALLBACK_NOTE_STEM : stem;
}

function sanitizeOnce(input: string): string {
  let stem = input
    .normalize("NFC")
    .replace(CONTROL_CHARACTERS, " ")
    .replace(INVISIBLE_CHARACTERS, "")
    .normalize("NFC")
    .replace(REPLACED_CHARACTERS, "-")
    .replace(WHITESPACE_RUN, " ");
  // Names the watcher ignores would be indexed at creation and dropped by a later scan.
  for (const source of IGNORED_NAME_SOURCES) {
    stem = stem.replace(new RegExp(source, "gi"), "-");
  }
  stem = stem.replace(LEADING_DOTS_AND_SPACES, "");
  stem = capBytes(stem, MAX_NOTE_STEM_BYTES).normalize("NFC").replace(TRAILING_DOTS_AND_SPACES, "");
  const dot = stem.indexOf(".");
  const first = dot === -1 ? stem : stem.slice(0, dot);
  // The marker goes right after the reserved part, so a second pass no longer sees a reserved name.
  return WINDOWS_RESERVED.has(first.trim().toUpperCase())
    ? `${first}_${stem.slice(first.length)}`
    : stem;
}

/** A folder segment Anton is willing to create or write into: it survives sanitizing unchanged. */
export function isSafeFolderSegment(segment: string): boolean {
  return segment === sanitizeNoteStem(segment) && segment === segment.normalize("NFC");
}

export function assertSafeFolderSegments(segments: readonly string[]): void {
  if (!segments.every(isSafeFolderSegment)) {
    throw new VaultError("not_writable");
  }
}
