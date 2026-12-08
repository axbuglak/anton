import { watch as fsWatch, type FSWatcher } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { NOTE_EXTENSION, createVaultPolicy } from "./vault-policy.js";

// Structurally the same as the `VaultChangeSource` port of `packages/memory`. This package may not
// import `memory` (ADR-0031), and TypeScript checks the match where `apps/server` wires them.
export type VaultWatchErrorCode = "watch_failed" | "watch_limit";

// Function-typed properties, not methods: method syntax is compared bivariantly, so a drifting
// parameter type would still compile. `apps/server` asserts type equality with the memory port.
export interface VaultChangeEvents {
  readonly onNoteChanged: (path: string) => void;
  readonly onRescanNeeded: () => void;
  readonly onFailure: (code: VaultWatchErrorCode) => void;
}

export interface FsVaultChangeSource {
  readonly start: (listener: VaultChangeEvents) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface FsChangeSourceOptions {
  readonly rootPath: string;
  readonly excludedFolders?: readonly string[];
  /** Injectable for tests. */
  readonly watch?: typeof fsWatch;
}

// Names that are editor, OS or sync-tool leftovers and never a note worth indexing on their own.
// A note that matches one of these is still found by the next full scan, which is the only place
// that decides what the vault contains.
const SYNC_CONFLICT =
  /\.sync-conflict-|\(conflicted copy|\.icloud$|\.tmp$|~$|^\.#|^~\$|\.sw[pxo]$|^\.sb-|^\.~lock\.|^\.goutputstream|\.tmp-|^\.tmp-/i;
// vim probes a directory with a numeric file (4913) and removes it at once.
const NUMERIC_NAME = /^\d+$/;
// A vanished name that ends like a file extension was a file, not a folder.
const FILE_EXTENSION = /\.[^.\s]{1,8}$/;
/** More stats in flight than this: stop asking the disk, ask for one scan instead. */
export const MAX_CONCURRENT_STATS = 8;
/** After a rescan request, further non-note events within this window add nothing. */
const RESCAN_QUIET_MS = 1000;

class WatchStartError extends Error {
  readonly code: VaultWatchErrorCode;

  constructor(code: VaultWatchErrorCode) {
    super("The vault watch could not be started.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.code = code;
  }
}

function codeOf(error: unknown): VaultWatchErrorCode {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  // inotify watch or instance limits (Linux) and the process file limit.
  return code === "ENOSPC" || code === "EMFILE" || code === "ENFILE"
    ? "watch_limit"
    : "watch_failed";
}

/**
 * Real-filesystem change source on `node:fs.watch` (recursive; macOS, Windows and, since Node 20,
 * Linux). The raw API is lossy: events carry only a name and `change` or `rename`, may repeat, and
 * the name can be missing. So the source reports "this note may have changed" (the indexer then
 * reads the truth from disk), and asks for a full scan when it cannot tell what happened.
 * Exclusions come from the vault policy, the same function the vault walk uses.
 */
export function createFsChangeSource(options: FsChangeSourceOptions): FsVaultChangeSource {
  const policy = createVaultPolicy(options.excludedFolders);
  const watch = options.watch ?? fsWatch;
  let watcher: FSWatcher | undefined;
  let realRoot: string | undefined;
  let active = 0;
  let statsInFlight = 0;
  let rescanRequestedAt = Number.NEGATIVE_INFINITY;

  function requestRescan(listener: VaultChangeEvents): void {
    rescanRequestedAt = Date.now();
    listener.onRescanNeeded();
  }

  async function handle(listener: VaultChangeEvents, owner: number, filename: string | null) {
    if (owner !== active) return;
    if (filename === null || filename === "") {
      requestRescan(listener);
      return;
    }
    const segments = filename
      .normalize("NFC")
      .split(sep)
      .filter((part) => part !== "");
    const name = segments.at(-1) ?? "";
    if (segments.length === 0 || segments.includes("..") || !policy.canRead(segments)) return;
    if (SYNC_CONFLICT.test(name)) return;
    const isNote = name.toLowerCase().endsWith(NOTE_EXTENSION);
    // A rescan is already on its way: nothing below can add to it, so skip every disk access.
    if (!isNote && Date.now() - rescanRequestedAt < RESCAN_QUIET_MS) return;
    if (statsInFlight >= MAX_CONCURRENT_STATS) {
      // A flood of events: stop asking the disk and let one scan sort it out.
      requestRescan(listener);
      return;
    }
    statsInFlight += 1;
    let kind: "directory" | "file" | "gone";
    try {
      kind = await kindOf(realRoot, segments);
    } finally {
      statsInFlight -= 1;
    }
    if (owner !== active) return;
    if (kind === "directory") {
      // Also a folder named like a note (`dir.md`): never hand a directory to the indexer.
      requestRescan(listener);
    } else if (isNote) {
      listener.onNoteChanged(segments.join("/"));
    } else if (kind === "gone" && !NUMERIC_NAME.test(name) && !FILE_EXTENSION.test(name)) {
      // A vanished extensionless name may have been a folder (moved or deleted): its notes got
      // no events of their own (observed on macOS).
      requestRescan(listener);
    }
  }

  return {
    async start(listener) {
      active += 1;
      const owner = active;
      try {
        realRoot = await realpath(options.rootPath);
      } catch (error) {
        throw new WatchStartError(codeOf(error));
      }
      // close() (or a newer start) ran while the path was being resolved: create nothing.
      if (owner !== active) return;
      try {
        watcher = watch(realRoot, { recursive: true, persistent: false }, (_type, filename) => {
          void handle(listener, owner, filename).catch(() => {
            requestRescan(listener);
          });
        });
      } catch (error) {
        throw new WatchStartError(codeOf(error));
      }
      watcher.on("error", (error) => {
        if (owner === active) listener.onFailure(codeOf(error));
      });
    },

    close() {
      active += 1;
      watcher?.close();
      watcher = undefined;
      return Promise.resolve();
    },
  };
}

async function kindOf(
  root: string | undefined,
  segments: readonly string[],
): Promise<"directory" | "file" | "gone"> {
  if (root === undefined) return "directory";
  try {
    return (await stat(join(root, ...segments))).isDirectory() ? "directory" : "file";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // Anything but "not there" (permissions, too many open files) is unknown: scan to be safe.
    return code === "ENOENT" || code === "ENOTDIR" ? "gone" : "directory";
  }
}
