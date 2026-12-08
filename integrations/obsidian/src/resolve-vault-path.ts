import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { VaultError } from "./vault-errors.js";
import { parseRelativePath, type VaultPolicy } from "./vault-policy.js";

export interface ResolvedVaultPath {
  /** Absolute real path (symlinks resolved). Every filesystem call uses this, never the input. */
  readonly absolute: string;
  /** Normalized relative path, `/` separated, as the caller named it. */
  readonly relativePath: string;
  /** Segments of the real path below the vault root: where the file really is. */
  readonly realSegments: readonly string[];
}

export function isInside(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  // A name like "..archive" is a normal entry, only ".." itself or "../x" leaves the root.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function segmentsBelow(realRoot: string, candidate: string): string[] {
  return relative(realRoot, candidate)
    .split(sep)
    .filter((part) => part !== "");
}

/**
 * The only place a vault path is built (ADR-0028). Order matters:
 * 1. parse lexically (no `..`, absolute, NUL, encoded tricks),
 * 2. check the read policy on the spelling the caller used,
 * 3. resolve symlinks, require the real path to stay in the vault,
 * 4. check the policy again on the real location, so a link or another spelling of an excluded
 *    folder cannot reach it.
 * `realRoot` must already be a real path (`realpath` of the configured vault).
 * Not atomic with the later read. Vaults get synced, so the read re-checks the opened file's
 * identity (see `readCapped`).
 */
export async function resolveVaultPath(
  realRoot: string,
  input: string,
  policy: VaultPolicy,
): Promise<ResolvedVaultPath> {
  const segments = parseRelativePath(input);
  if (segments.length === 0 || !policy.canRead(segments)) {
    throw new VaultError(segments.length === 0 ? "invalid_path" : "not_readable");
  }

  let absolute: string;
  try {
    absolute = await realpath(join(realRoot, ...segments));
  } catch (error) {
    throw new VaultError(isMissing(error) ? "not_found" : "io_error");
  }
  if (!isInside(realRoot, absolute)) {
    throw new VaultError("path_escapes_vault");
  }
  const realSegments = segmentsBelow(realRoot, absolute);
  if (!policy.canRead(realSegments)) {
    throw new VaultError("not_readable");
  }
  return {
    absolute,
    relativePath: segments.map((segment) => segment.normalize("NFC")).join("/"),
    realSegments,
  };
}

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
