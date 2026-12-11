import { isAbsolute, relative, resolve } from "node:path";

/**
 * `--out` is a path inside `storage/` (gitignored runtime data) and nothing else (ADR-0064).
 * Absolute paths and `..` escapes are refused with a fixed message that does not echo the value.
 */
export function resolveOutPath(value, repositoryRoot) {
  const storage = resolve(repositoryRoot, "storage");
  if (isAbsolute(value)) throw new Error("--out must be a relative path inside storage/");
  const target = resolve(repositoryRoot, value);
  const inside = relative(storage, target);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error("--out must be a relative path inside storage/");
  }
  return target;
}
