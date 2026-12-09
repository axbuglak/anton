import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { MemoryService } from "../memory/index.js";
import { createMemoryService } from "../memory/create-memory-service.js";
import { createLogger } from "../logging/create-logger.js";

// A generated vault in the OS temp directory and an in-memory database. Never a real vault.

export interface VaultFixture {
  readonly memory: MemoryService;
  readonly root: string;
  close(): Promise<void>;
}

export async function createVaultFixture(
  notes: Record<string, string>,
  excludedFolders: string[] = [],
  writableFolders: string[] = [],
): Promise<VaultFixture> {
  const root = mkdtempSync(join(tmpdir(), "anton-obsidian-tools-"));
  for (const [path, content] of Object.entries(notes)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  const database: SqliteDatabase = openDatabase({ path: ":memory:" });
  migrateDatabase(database);
  const memory = await createMemoryService({
    obsidian: {
      vaultPath: root,
      excludedFolders,
      watch: false,
      writeEnabled: writableFolders.length > 0,
      writableFolders,
    },
    database,
    clock: { now: () => new Date() },
    logger: createLogger({ level: "silent", secretValues: [] }),
  });
  if (memory === undefined) throw new Error("fixture vault could not be opened");
  await memory.reindex();
  return {
    memory,
    root,
    close: async () => {
      await memory.close();
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
