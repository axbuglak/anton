import { createFsChangeSource, createLocalVaultFs, VaultError } from "@anton/integration-obsidian";
import type { Clock, NoteIndexStore } from "@anton/domain";
import { createSqliteNoteIndexStore } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import {
  MemoryIndexError,
  createIndexer,
  createSearchService,
  createVaultWatcher,
  serializeIndexer,
} from "@anton/memory";
import type { VaultChangeSource } from "@anton/memory";
import type { ObsidianConfig } from "../config/app-config.js";
import type { Logger } from "../logging/logger.js";
import { createNoteAnalyzer } from "./create-note-analyzer.js";
import { createNoteSource } from "./create-note-source.js";
import { assembleMemoryService, type MemoryService } from "./memory-service.js";

export interface MemoryServiceDeps {
  readonly obsidian: ObsidianConfig;
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Timing overrides for tests. */
  readonly watchTimings?: WatchTimings;
  /** Wraps the change source, so a test can count opens and closes (P7-06). Never set in production. */
  readonly wrapChangeSource?: (source: VaultChangeSource) => VaultChangeSource;
}

type WatchTimings = Partial<
  Pick<
    Parameters<typeof createVaultWatcher>[0],
    | "quietMs"
    | "maxDelayMs"
    | "cooldownMs"
    | "maxPending"
    | "minScanIntervalMs"
    | "safetyScanMs"
    | "healthyMs"
    | "backoffInitialMs"
    | "backoffMaxMs"
    | "closeWaitMs"
    | "verifyMs"
  >
>;

/**
 * Wires the vault, the parser and the index. Returns undefined when no vault is configured or the
 * configured one cannot be opened: the server still starts and the memory routes answer
 * `memory_disabled`. The log line carries a fixed code, never the vault path.
 */
export async function createMemoryService(
  deps: MemoryServiceDeps,
): Promise<MemoryService | undefined> {
  const { vaultPath, excludedFolders, writeEnabled, writableFolders } = deps.obsidian;
  // Both switches, or no write path exists at all: the vault is opened read-only (ADR-0033).
  if (writeEnabled && writableFolders.length === 0) {
    deps.logger.warn(
      { code: "write_enabled_without_folders" },
      "note creation is switched on but no writable folder is set, writes stay off",
    );
  }
  const writes = writeEnabled && writableFolders.length > 0;
  if (vaultPath === undefined) {
    return undefined;
  }
  let vault;
  try {
    vault = await createLocalVaultFs({
      rootPath: vaultPath,
      excludedFolders,
      writableFolders: writes ? writableFolders : [],
    });
  } catch (error) {
    deps.logger.warn(
      { errorCode: error instanceof VaultError ? error.code : "unknown" },
      "vault could not be opened, memory is disabled",
    );
    return undefined;
  }
  const store: NoteIndexStore = createSqliteNoteIndexStore(deps.database, { clock: deps.clock });
  // One queue for every index write (manual reindex, startup scan, watcher), see ADR-0031.
  const indexer = serializeIndexer(
    createIndexer({
      source: createNoteSource(vault, vaultPath),
      analyzer: createNoteAnalyzer(),
      store,
    }),
  );
  // Rows indexed before a folder was excluded (or a note deleted while the server was off) must
  // not stay searchable until the next manual reindex. Listing only, no note is read. It refuses
  // to purge on an empty or partly unreadable vault, so a failure here only leaves rows in place.
  try {
    await indexer.purgeRemoved();
  } catch (error) {
    deps.logger.warn(
      { errorCode: error instanceof MemoryIndexError ? error.code : "unknown" },
      "startup purge of removed notes skipped",
    );
  }
  const realSource: VaultChangeSource = createFsChangeSource({
    rootPath: vaultPath,
    excludedFolders,
  });
  const source = deps.wrapChangeSource?.(realSource) ?? realSource;
  return assembleMemoryService({
    indexer,
    search: createSearchService(store),
    noteIndex: store,
    notes: vault,
    writer: writes ? vault : undefined,
    clock: deps.clock,
    stats: () => store.stats(),
    createWatcher: deps.obsidian.watch
      ? (callbacks) =>
          createVaultWatcher({
            source,
            ...callbacks,
            onError: (code) => {
              // Fixed code only: an error message could carry a path.
              deps.logger.warn({ errorCode: code }, "vault watcher problem");
              callbacks.onError(code);
            },
            ...deps.watchTimings,
          })
      : undefined,
  });
}
