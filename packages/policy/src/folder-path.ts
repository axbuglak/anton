const MAX_FOLDER_CHARS = 1024;
const DRIVE_PREFIX = /^[a-zA-Z]:/;
// Control, format (bidi, zero width), private-use and surrogate characters have no place in a
// folder name the policy would let through.
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u;

/**
 * Splits a vault-relative folder into segments, or returns undefined when its spelling is not
 * acceptable. Deliberately stricter than the vault: any `%` is refused (so no encoded `..` or
 * separator can survive a later decoding step), as are `\`, a leading `/`, a drive prefix, `..`
 * and invisible characters. A `.` segment and empty segments (a trailing `/`) are dropped.
 * Nothing is case-folded or normalized: a different spelling is a different folder, so the
 * policy can only deny more than the vault, never less.
 */
export function parseFolderPath(raw: unknown): readonly string[] | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_FOLDER_CHARS) {
    return undefined;
  }
  if (raw.includes("\\") || raw.includes("%") || raw.startsWith("/") || DRIVE_PREFIX.test(raw)) {
    return undefined;
  }
  if (UNSAFE_CHARACTERS.test(raw)) return undefined;
  const segments = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
  return segments.includes("..") ? undefined : segments;
}

/** True when `folder` is `allowed` itself or somewhere below it. Exact, case-sensitive. */
export function isInsideFolder(allowed: readonly string[], folder: readonly string[]): boolean {
  return (
    allowed.length > 0 &&
    allowed.length <= folder.length &&
    allowed.every((segment, index) => folder[index] === segment)
  );
}
