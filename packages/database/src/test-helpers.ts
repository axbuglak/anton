import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqliteDatabase } from "./sqlite-database.js";

// Shared by the tests only. Never imported from production code.
const createdDirs: string[] = [];

export function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "anton-db-test-"));
  createdDirs.push(dir);
  return dir;
}

/** Call from afterEach, after closing every database handle. */
export function removeTempDirs(): void {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function writeMigrationFiles(files: Record<string, string | Buffer>): string {
  const dir = makeTempDir();
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

export function schemaSnapshot(db: SqliteDatabase): unknown[] {
  return db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
}
