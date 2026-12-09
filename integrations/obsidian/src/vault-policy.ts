import { VaultError } from "./vault-errors.js";

/** Never readable, whatever the user configures. */
export const ALWAYS_EXCLUDED_FOLDERS: readonly string[] = [".obsidian", ".trash"];
/** The only folder Anton may write to (ADR-0028). Matched exactly, see `canWrite`. */
export const WRITABLE_FOLDER = "Anton";
export const NOTE_EXTENSION = ".md";

const ENCODED_SEPARATOR = /%(?:2f|5c|00)/i;

/**
 * Splits a vault-relative path into segments, or throws `invalid_path`. Pure and lexical: the only
 * place a caller-supplied path is interpreted. Backslashes are refused instead of being treated as
 * separators, so a path means the same thing on every platform. `.` and empty segments are dropped.
 */
export function parseRelativePath(input: string): string[] {
  if (input.includes("\0") || input.includes("\\")) {
    throw new VaultError("invalid_path");
  }
  if (input.startsWith("/") || /^[a-zA-Z]:/.test(input)) {
    throw new VaultError("invalid_path");
  }
  if (hasEncodedTraversal(input)) {
    throw new VaultError("invalid_path");
  }
  const segments = input.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    throw new VaultError("invalid_path");
  }
  return segments;
}

// No layer decodes a path, but a caller that did would turn "%2e%2e" into "..". Refusing the
// encoded form keeps a later decoding step (or another client) from becoming a bypass.
function hasEncodedTraversal(input: string): boolean {
  if (!input.includes("%")) {
    return false;
  }
  if (ENCODED_SEPARATOR.test(input)) {
    return true;
  }
  try {
    return decodeURIComponent(input).split("/").includes("..");
  } catch {
    return false;
  }
}

// Folded for comparison only. Case folding covers case-insensitive filesystems (macOS default),
// NFC covers the NFC/NFD split between macOS and Linux. Over-matching on a case-sensitive
// filesystem only hides more, which is the safe direction for a deny list.
function fold(segment: string): string {
  return segment.normalize("NFC").toLowerCase();
}

export interface VaultPolicy {
  canRead(segments: readonly string[]): boolean;
  /**
   * LEXICAL ONLY: a file path inside the writable folder, exact spelling (a folder named `anton`
   * is not it), never under `.obsidian` or `.trash`. It does not touch the disk. P4-06 MUST NOT
   * rely on it alone: it must realpath the parent directory, require it to be inside
   * <realRoot>/Anton (exact case), and create the file with O_NOFOLLOW|O_EXCL, refusing symlink
   * and hardlink targets (nlink 1).
   */
  canWrite(segments: readonly string[]): boolean;
}

/** Throws `invalid_path` for an entry that is not a plain relative folder path. */
export function parseExcludedFolder(entry: string): string[] {
  const segments = parseRelativePath(entry.trim());
  if (segments.length === 0) {
    throw new VaultError("invalid_path");
  }
  return segments;
}

export function createVaultPolicy(configuredExclusions: readonly string[] = []): VaultPolicy {
  const excluded = [...ALWAYS_EXCLUDED_FOLDERS, ...configuredExclusions].map((entry) =>
    parseExcludedFolder(entry).map(fold),
  );

  const isExcluded = (segments: readonly string[]): boolean => {
    const folded = segments.map(fold);
    return excluded.some((prefix) => prefix.every((part, index) => folded[index] === part));
  };

  return {
    canRead: (segments) => !isExcluded(segments),
    canWrite: (segments) =>
      segments.length >= 2 &&
      segments[0]?.normalize("NFC") === WRITABLE_FOLDER &&
      !isExcluded(segments) &&
      // Obsidian config and trash are never ours to write, even below Anton/.
      !segments.some((segment) => ALWAYS_EXCLUDED_FOLDERS.includes(fold(segment))),
  };
}

/**
 * One entry of the writable-folder allowlist: a folder at or below `Anton/` (exact spelling), never
 * under `.obsidian` or `.trash`. Throws `invalid_path` otherwise, so a bad setting fails at startup.
 */
export function parseWritableFolder(entry: string): string[] {
  const segments = parseExcludedFolder(entry).map((segment) => segment.normalize("NFC"));
  const hidden = segments.some((segment) => ALWAYS_EXCLUDED_FOLDERS.includes(fold(segment)));
  if (segments[0] !== WRITABLE_FOLDER || hidden) {
    throw new VaultError("invalid_path");
  }
  return segments;
}
