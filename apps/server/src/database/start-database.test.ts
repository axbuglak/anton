import { MigrationError, type SqliteDatabase } from "@anton/database";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDatabase } from "./start-database.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeDatabase() {
  const close = vi.fn();
  return { database: { close } as unknown as SqliteDatabase, close };
}

describe("startDatabase", () => {
  it("returns the opened database and the migration result", () => {
    const { database, close } = createFakeDatabase();
    const result = { applied: [{ version: 1, name: "initial" }] };
    const openDatabase = vi.fn(() => database);
    const migrateDatabase = vi.fn(() => result);

    const started = startDatabase({ path: ":memory:", openDatabase, migrateDatabase });

    expect(started).toEqual({ database, result });
    expect(openDatabase).toHaveBeenCalledWith({ path: ":memory:" });
    expect(migrateDatabase).toHaveBeenCalledWith(database, {});
    expect(close).not.toHaveBeenCalled();
  });

  it("passes the clock to the migration", () => {
    const { database } = createFakeDatabase();
    const migrateDatabase = vi.fn(() => ({ applied: [] }));
    const now = () => new Date("2026-01-01T00:00:00.000Z");

    startDatabase({ path: ":memory:", now, openDatabase: () => database, migrateDatabase });

    expect(migrateDatabase).toHaveBeenCalledWith(database, { now });
  });

  it("closes the database and rethrows the same error when migrating fails", () => {
    const { database, close } = createFakeDatabase();
    const failure = new MigrationError("migration_failed", "Migration 2 (add_tables) failed");

    expect(() =>
      startDatabase({
        path: ":memory:",
        openDatabase: () => database,
        migrateDatabase: () => {
          throw failure;
        },
      }),
    ).toThrow(failure);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens and migrates a real database file in a temp directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "anton-start-db-"));
    tempDirs.push(dir);
    const path = join(dir, "nested", "anton.sqlite");

    const { database, result } = startDatabase({ path });
    try {
      const row = database.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
      expect(row?.["version"]).toBe(Math.max(...result.applied.map((applied) => applied.version)));
    } finally {
      database.close();
    }
  });
});
