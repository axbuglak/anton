import { createLocalVaultFs, VaultError } from "@anton/integration-obsidian";
import type { Clock, NoteIndexStore } from "@anton/domain";
import { createSqliteNoteIndexStore } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { MemoryIndexError, createIndexer, createSearchService } from "@anton/memory";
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
}

/**
 * Wires the vault, the parser and the index. Returns undefined when no vault is configured or the
 * configured one cannot be opened: the server still starts and the memory routes answer
 * `memory_disabled`. The log line carries a fixed code, never the vault path.
 */
export async function createMemoryService(
  deps: MemoryServiceDeps,
): Promise<MemoryService | undefined> {
  const { vaultPath, excludedFolders } = deps.obsidian;
  if (vaultPath === undefined) {
    return undefined;
  }
  let vault;
  try {
    vault = await createLocalVaultFs({ rootPath: vaultPath, excludedFolders });
  } catch (error) {
    deps.logger.warn(
      { errorCode: error instanceof VaultError ? error.code : "unknown" },
      "vault could not be opened, memory is disabled",
    );
    return undefined;
  }
  const store: NoteIndexStore = createSqliteNoteIndexStore(deps.database, { clock: deps.clock });
  const indexer = createIndexer({
    source: createNoteSource(vault, vaultPath),
    analyzer: createNoteAnalyzer(),
    store,
  });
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
  return assembleMemoryService({ indexer, search: createSearchService(store) });
}
