import { readdir, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { NODE_WRITE_OPS, createNoteFile, type WriteOps } from "./create-file.js";
import { readCapped, type FileIdentity } from "./read-capped.js";
import { isInside, isMissing, resolveVaultPath } from "./resolve-vault-path.js";
import { VaultError } from "./vault-errors.js";
import type { NoteListReport, NoteStat, VaultFs } from "./vault-fs.js";
import {
  NOTE_EXTENSION,
  createVaultPolicy,
  parseWritableFolder,
  type VaultPolicy,
} from "./vault-policy.js";

export const DEFAULT_MAX_NOTE_BYTES = 1024 * 1024;
/** A listing is held in memory, so a runaway vault (or a link loop) must stop somewhere. */
export const MAX_LISTED_NOTES = 100_000;
export const MAX_DIRECTORY_DEPTH = 32;
/** Largest text `createFile` accepts, in bytes. */
export const DEFAULT_MAX_CREATE_BYTES = 128 * 1024;

export interface LocalVaultOptions {
  readonly rootPath: string;
  /** Extra folders, relative to the vault, on top of `.obsidian` and `.trash`. */
  readonly excludedFolders?: readonly string[];
  readonly maxNoteBytes?: number;
  /**
   * Folders `createFile` may write to, each at or below `Anton/` (checked here, so a bad entry
   * fails at startup with `invalid_path`). Empty or absent: the vault is read-only.
   */
  readonly writableFolders?: readonly string[];
  readonly maxCreateBytes?: number;
  /** Test seam to fail single filesystem steps. Not for production use. */
  readonly writeOps?: WriteOps;
  /** Listing limits, injectable for tests. */
  readonly maxListedNotes?: number;
  readonly maxDirectoryDepth?: number;
}

function isNoteName(name: string): boolean {
  return name.toLowerCase().endsWith(NOTE_EXTENSION);
}

function toStat(path: string, sizeBytes: number, modified: Date): NoteStat {
  return { path, sizeBytes, modifiedAt: modified.toISOString() };
}

/**
 * Startup check included: throws `vault_unavailable` when the root is missing or not a directory.
 * The root is resolved once, so a later swap of the configured path cannot move the boundary.
 */
export async function createLocalVaultFs(options: LocalVaultOptions): Promise<VaultFs> {
  const maxNoteBytes = options.maxNoteBytes ?? DEFAULT_MAX_NOTE_BYTES;
  const policy = createVaultPolicy(options.excludedFolders);
  const realRoot = await resolveRoot(options.rootPath);
  const writableFolders = (options.writableFolders ?? []).map(parseWritableFolder);

  const limits: WalkLimits = {
    maxNotes: options.maxListedNotes ?? MAX_LISTED_NOTES,
    maxDepth: options.maxDirectoryDepth ?? MAX_DIRECTORY_DEPTH,
  };

  async function statResolved(
    path: string,
  ): Promise<{ stat: NoteStat; absolute: string; identity: FileIdentity }> {
    const resolved = await resolveVaultPath(realRoot, path, policy);
    const last = resolved.realSegments.at(-1) ?? "";
    if (!isNoteName(resolved.relativePath) || !isNoteName(last)) {
      throw new VaultError("not_a_note");
    }
    const info = await safeStat(resolved.absolute);
    if (!info.isFile()) {
      throw new VaultError("not_a_note");
    }
    return {
      stat: toStat(resolved.relativePath, info.size, info.mtime),
      absolute: resolved.absolute,
      identity: { ino: info.ino, dev: info.dev },
    };
  }

  async function listReport(): Promise<NoteListReport> {
    const notes: NoteStat[] = [];
    const progress = { skippedDirectories: 0 };
    await walk(realRoot, policy, limits, [], notes, progress);
    notes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { notes, skippedDirectories: progress.skippedDirectories };
  }

  return {
    async statNote(path) {
      return (await statResolved(path)).stat;
    },

    async readNote(path) {
      const { stat: noteStat, absolute, identity } = await statResolved(path);
      if (noteStat.sizeBytes > maxNoteBytes) {
        throw new VaultError("too_large");
      }
      return { ...noteStat, content: await readCapped(absolute, maxNoteBytes, identity) };
    },

    async listNotes() {
      return (await listReport()).notes;
    },

    listNotesReport: listReport,

    createFile: (request) =>
      createNoteFile(
        {
          realRoot,
          policy,
          writableFolders,
          maxBytes: options.maxCreateBytes ?? DEFAULT_MAX_CREATE_BYTES,
          ops: options.writeOps ?? NODE_WRITE_OPS,
        },
        request,
      ),
  };
}

async function resolveRoot(rootPath: string): Promise<string> {
  try {
    const real = await realpath(rootPath);
    if (!(await stat(real)).isDirectory()) {
      throw new VaultError("vault_unavailable");
    }
    return real;
  } catch (error) {
    throw error instanceof VaultError ? error : new VaultError("vault_unavailable");
  }
}

async function safeStat(absolute: string) {
  try {
    return await stat(absolute);
  } catch (error) {
    throw new VaultError(isMissing(error) ? "not_found" : "io_error");
  }
}

const ENTRY_GONE_CODES = ["ENOENT", "ELOOP", "ENOTDIR"];
// A folder we may not read is skipped, the rest of the vault is still listed.
const SKIPPED_DIRECTORY_CODES = ["ENOENT", "ENOTDIR", "EACCES", "EPERM"];

function hasCode(error: unknown, codes: readonly string[]): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code !== undefined && codes.includes(code);
}

interface WalkLimits {
  readonly maxNotes: number;
  readonly maxDepth: number;
}

// Directory symlinks are never followed: a target inside the vault is listed under its own real
// path, and a target outside is not ours. This also makes link loops and listing order irrelevant.
async function walk(
  realRoot: string,
  policy: VaultPolicy,
  limits: WalkLimits,
  segments: readonly string[],
  notes: NoteStat[],
  progress: { skippedDirectories: number },
): Promise<void> {
  if (segments.length > limits.maxDepth) {
    throw new VaultError("too_deep");
  }
  let entries;
  try {
    entries = await readdir(join(realRoot, ...segments), { withFileTypes: true });
  } catch (error) {
    // The root itself unreadable is a failure, not an empty vault.
    if (hasCode(error, SKIPPED_DIRECTORY_CODES) && segments.length > 0) {
      progress.skippedDirectories += 1;
      return;
    }
    throw new VaultError("io_error");
  }
  for (const entry of entries) {
    const entrySegments = [...segments, entry.name];
    if (!policy.canRead(entrySegments)) {
      continue;
    }
    // File links are followed only when their real target stays inside the vault and the policy.
    const target = await resolveEntry(realRoot, policy, entrySegments);
    if (target === undefined) {
      continue;
    }
    if (target.info.isDirectory()) {
      if (!entry.isSymbolicLink()) {
        await walk(realRoot, policy, limits, entrySegments, notes, progress);
      }
    } else if (target.info.isFile() && isNoteName(entry.name) && isNoteName(target.name)) {
      if (notes.length >= limits.maxNotes) {
        throw new VaultError("too_many_notes");
      }
      notes.push(
        toStat(
          entrySegments.map((part) => part.normalize("NFC")).join("/"),
          target.info.size,
          target.info.mtime,
        ),
      );
    }
  }
}

async function resolveEntry(realRoot: string, policy: VaultPolicy, segments: readonly string[]) {
  try {
    const absolute = await realpath(join(realRoot, ...segments));
    if (!isInside(realRoot, absolute)) {
      return undefined;
    }
    const real = relative(realRoot, absolute).split(sep);
    if (!policy.canRead(real)) {
      return undefined;
    }
    return { absolute, name: real.at(-1) ?? "", info: await stat(absolute) };
  } catch (error) {
    // A broken link, a link loop or a file removed during the walk is simply not a note.
    if (hasCode(error, ENTRY_GONE_CODES)) {
      return undefined;
    }
    throw new VaultError("io_error");
  }
}
