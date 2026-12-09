import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { join } from "node:path";
import {
  assertSafeFolderSegments,
  foldName,
  sanitizeNoteStem,
  toWellFormedText,
} from "./note-name.js";
import { isInside } from "./resolve-vault-path.js";
import { VaultError } from "./vault-errors.js";
import type { CreateFileRequest, CreatedFile } from "./vault-fs.js";
import {
  NOTE_EXTENSION,
  WRITABLE_FOLDER,
  parseRelativePath,
  type VaultPolicy,
} from "./vault-policy.js";

/** `name`, `name 2`, `name 3`, ... This many candidates are tried before giving up. */
export const MAX_COLLISION_ATTEMPTS = 500;
/** Longest vault-relative path of a created note, in characters. The index accepts 1024. */
export const MAX_CREATED_PATH_CHARS = 512;
/** PATH_MAX is 1024 on macOS: stay clear of it, bytes not characters. */
const MAX_ABSOLUTE_PATH_BYTES = 900;
const MAX_FOLDER_DEPTH = 8;
// Default open mode: the process umask decides who can read the note, like any file Obsidian makes,
// so a container or another user that must read the vault is not locked out. O_EXCL and O_NOFOLLOW
// are what protect the create, not the mode (ADR-0033).
const FILE_MODE = 0o666;
/** New sub folders below an allowlisted folder. A model cannot grow an unbounded tree. */
export const MAX_NEW_FOLDER_LEVELS = 2;
const STALE_TEMP_NAME = /^\.anton-create-[0-9a-f]{24}\.tmp$/;
const STALE_LINKED_TEMP_MS = 5 * 60_000;
const STALE_SINGLE_TEMP_MS = 60 * 60_000;
const TEMP_PREFIX = ".anton-create-";
// Matches the watcher's ignore list (`\.tmp$`), so a temp file is never indexed or announced.
const TEMP_SUFFIX = ".tmp";

/**
 * The filesystem calls the write path makes, injectable so tests can fail any step. Production
 * uses `NODE_WRITE_OPS`.
 */
export type WriteOps = Pick<
  typeof fsPromises,
  "mkdir" | "open" | "link" | "unlink" | "lstat" | "readdir" | "realpath"
>;

export const NODE_WRITE_OPS: WriteOps = {
  mkdir: fsPromises.mkdir,
  open: fsPromises.open,
  link: fsPromises.link,
  unlink: fsPromises.unlink,
  lstat: fsPromises.lstat,
  readdir: fsPromises.readdir,
  realpath: fsPromises.realpath,
};

export interface CreateFileContext {
  readonly realRoot: string;
  readonly policy: VaultPolicy;
  /** Parsed allowlist entries (each starts with `Anton`). Empty means no writes at all. */
  readonly writableFolders: readonly (readonly string[])[];
  readonly maxBytes: number;
  readonly ops: WriteOps;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isInsideAllowlist(
  allowlist: readonly (readonly string[])[],
  folder: readonly string[],
): boolean {
  return allowlist.some(
    (entry) =>
      entry.length <= folder.length &&
      folder.length - entry.length <= MAX_NEW_FOLDER_LEVELS &&
      entry.every((part, index) => folder[index] === part),
  );
}

/**
 * Everything decided before the disk is touched (ADR-0033): a lexical, allowlist and size check.
 * Throws `invalid_path`, `not_writable` or `too_large` with fixed messages.
 */
function planCreate(context: CreateFileContext, request: CreateFileRequest) {
  const folder = parseRelativePath(request.folder).map((segment) => segment.normalize("NFC"));
  if (folder.length === 0 || folder.length > MAX_FOLDER_DEPTH) {
    throw new VaultError(folder.length === 0 ? "invalid_path" : "not_writable");
  }
  assertSafeFolderSegments(folder);
  const stem = sanitizeNoteStem(request.title);
  if (
    !isInsideAllowlist(context.writableFolders, folder) ||
    !context.policy.canWrite([...folder, `${stem}${NOTE_EXTENSION}`])
  ) {
    throw new VaultError("not_writable");
  }
  const data = Buffer.from(toWellFormedText(request.content), "utf8");
  if (data.length > context.maxBytes) {
    throw new VaultError("too_large");
  }
  const longest = `${folder.join("/")}/${stem} ${String(MAX_COLLISION_ATTEMPTS)}${NOTE_EXTENSION}`;
  if (
    longest.length > MAX_CREATED_PATH_CHARS ||
    Buffer.byteLength(join(context.realRoot, longest), "utf8") > MAX_ABSOLUTE_PATH_BYTES
  ) {
    throw new VaultError("invalid_path");
  }
  return { folder, stem, data };
}

async function lstatIfPresent(ops: WriteOps, path: string) {
  try {
    return await ops.lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

// A case-insensitive filesystem answers "anton" for "Anton". The listing shows the stored
// spelling, so only an exact match counts: the allowlist is spelled exactly.
async function requireStoredName(ops: WriteOps, parent: string, name: string): Promise<void> {
  const names = await ops.readdir(parent);
  if (!names.some((entry) => entry.normalize("NFC") === name)) {
    throw new VaultError("not_writable");
  }
}

/**
 * Walks the folder below the vault root one segment at a time. A missing segment is created (the
 * allowlist already says Anton may write here), and every segment, existing or new, is re-checked
 * with lstat: a symlink or a file is refused, and the stored name must match exactly. Returns the
 * real absolute path of the folder.
 */
async function ensureFolder(
  context: CreateFileContext,
  folder: readonly string[],
): Promise<string> {
  const { ops, realRoot } = context;
  let current = realRoot;
  for (const segment of folder) {
    const next = join(current, segment);
    let info = await lstatIfPresent(ops, next);
    if (info === undefined) {
      try {
        await ops.mkdir(next);
      } catch (error) {
        // Created by someone else meanwhile: fine, it is checked below like any other folder.
        if (errorCode(error) !== "EEXIST") throw error;
      }
      info = await lstatIfPresent(ops, next);
    }
    if (info === undefined || !info.isDirectory()) {
      throw new VaultError("not_writable");
    }
    await requireStoredName(ops, current, segment);
    current = next;
  }
  await assertRealFolder(context, current);
  return current;
}

// The real path must equal the walked path (no link anywhere in it) and stay in <root>/Anton.
async function assertRealFolder(context: CreateFileContext, expected: string): Promise<void> {
  const real = await context.ops.realpath(expected);
  const writableRoot = join(context.realRoot, WRITABLE_FOLDER);
  if (real.normalize("NFC") !== expected.normalize("NFC") || !isInside(writableRoot, real)) {
    throw new VaultError("not_writable");
  }
}

async function removeQuietly(ops: WriteOps, path: string): Promise<void> {
  try {
    await ops.unlink(path);
  } catch {
    // Best effort on purpose: a stray temp file is ignored by the watcher and the listing, and the
    // error that got us here (if any) is the one worth reporting.
  }
}

async function syncFolderQuietly(ops: WriteOps, folder: string): Promise<void> {
  try {
    const handle = await ops.open(folder, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best effort on purpose: not every filesystem allows a folder fsync, and the note is already
    // published and complete.
  }
}

interface WrittenTemp {
  readonly path: string;
  readonly ino: number;
  readonly dev: number;
}

/** A fresh, private temp file in the target folder, written and fsynced. Never at a final name. */
async function writeTemp(ops: WriteOps, parent: string, data: Buffer): Promise<WrittenTemp> {
  const path = join(parent, `${TEMP_PREFIX}${randomBytes(12).toString("hex")}${TEMP_SUFFIX}`);
  const handle = await ops.open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    FILE_MODE,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) {
      throw new VaultError("io_error");
    }
    await handle.writeFile(data);
    await handle.sync();
    return { path, ino: info.ino, dev: info.dev };
  } catch (error) {
    await handle.close().catch(() => undefined);
    await removeQuietly(ops, path);
    throw error;
  } finally {
    // A second close after the catch above is a harmless no-op on a closed handle.
    await handle.close().catch(() => undefined);
  }
}

/**
 * Creates a new note and never replaces anything (ADR-0033).
 *
 * The text goes to a temp file in the same folder first. It is then published with `link()`: a
 * hard link fails with EEXIST when the name exists in ANY form (file, folder, symlink, FIFO,
 * hardlink, another spelling on a case-insensitive disk), so the final name is claimed
 * atomically and an existing entry is never opened or touched. `rename()` would overwrite. A
 * name that is taken moves to the next suffix. A failure at any step leaves nothing at the final
 * name, because the final name only ever appears complete.
 */
export async function createNoteFile(
  context: CreateFileContext,
  request: CreateFileRequest,
): Promise<CreatedFile> {
  const { folder, stem, data } = planCreate(context, request);
  try {
    return await publishNote(context, folder, stem, data);
  } catch (error) {
    throw error instanceof VaultError ? error : new VaultError("io_error");
  }
}

async function publishNote(
  context: CreateFileContext,
  folder: readonly string[],
  stem: string,
  data: Buffer,
): Promise<CreatedFile> {
  const { ops } = context;
  const parent = await ensureFolder(context, folder);
  const listing = await ops.readdir(parent);
  await removeStaleTemps(ops, parent, listing);
  const taken = new Set(listing.map(foldName));
  const temp = await writeTemp(ops, parent, data);
  try {
    for (let attempt = 1; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
      const name = `${attempt === 1 ? stem : `${stem} ${String(attempt)}`}${NOTE_EXTENSION}`;
      if (taken.has(foldName(name))) continue;
      const finalPath = join(parent, name);
      try {
        await ops.link(temp.path, finalPath);
      } catch (error) {
        if (errorCode(error) === "EEXIST") {
          taken.add(foldName(name));
          // Others are creating here too: one fresh listing skips the names they took, instead of
          // one failed link per name.
          for (const entry of await ops.readdir(parent)) taken.add(foldName(entry));
          continue;
        }
        throw error;
      }
      await confirmPublished(context, parent, finalPath, temp);
      await syncFolderQuietly(ops, parent);
      return {
        path: `${folder.join("/")}/${name}`,
        suffixAdded: attempt > 1,
        sizeBytes: data.length,
      };
    }
    throw new VaultError("name_unavailable");
  } finally {
    await removeQuietly(ops, temp.path);
  }
}

// The folder could have been swapped for a link between the check and the publish (a sync client,
// another process). If so, or if the name is not our file, the call fails closed. Our own link is
// removed again, but ONLY when a fresh lstat shows the same inode and device as our temp file and
// a link count of at least 2: anything else at that name is not ours and is left alone. POSIX has
// no unlink-by-inode, so a swap in the instant between that lstat and the unlink is a residual
// race (ADR-0033).
async function confirmPublished(
  context: CreateFileContext,
  parent: string,
  finalPath: string,
  temp: WrittenTemp,
): Promise<void> {
  const { ops } = context;
  try {
    await assertRealFolder(context, parent);
    const info = await ops.lstat(finalPath);
    if (!info.isFile() || info.ino !== temp.ino || info.dev !== temp.dev) {
      throw new VaultError("io_error");
    }
  } catch (error) {
    await removeOwnLink(ops, finalPath, temp);
    throw error instanceof VaultError ? error : new VaultError("io_error");
  }
}

async function removeOwnLink(ops: WriteOps, path: string, temp: WrittenTemp): Promise<void> {
  try {
    const info = await ops.lstat(path);
    if (info.isFile() && info.ino === temp.ino && info.dev === temp.dev && info.nlink >= 2) {
      await ops.unlink(path);
    }
  } catch {
    // Best effort on purpose: when in doubt nothing is deleted.
  }
}

/**
 * Removes leftovers of a crash: only files named exactly like our temp files. One still
 * hard-linked to a note in the same folder and older than 5 minutes, or alone and older than an
 * hour. Never touches any other name.
 */
async function removeStaleTemps(
  ops: WriteOps,
  parent: string,
  names: readonly string[],
): Promise<void> {
  const now = Date.now();
  for (const name of names.filter((entry) => STALE_TEMP_NAME.test(entry))) {
    try {
      const path = join(parent, name);
      const info = await ops.lstat(path);
      if (!info.isFile()) continue;
      const age = now - info.mtimeMs;
      let stale = info.nlink === 1 && age > STALE_SINGLE_TEMP_MS;
      if (!stale && info.nlink >= 2 && age > STALE_LINKED_TEMP_MS) {
        for (const other of names.filter((entry) => entry.toLowerCase().endsWith(NOTE_EXTENSION))) {
          const sibling = await ops.lstat(join(parent, other));
          if (sibling.isFile() && sibling.ino === info.ino && sibling.dev === info.dev) {
            stale = true;
            break;
          }
        }
      }
      if (stale) await ops.unlink(path);
    } catch {
      // Best effort on purpose: housekeeping must never fail a create.
    }
  }
}
