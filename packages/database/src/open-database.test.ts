import { chmodSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseError } from "./errors.js";
import { openDatabase } from "./open-database.js";
import type { SqliteDatabase } from "./sqlite-database.js";
import { makeTempDir, removeTempDirs } from "./test-helpers.js";

const openHandles: SqliteDatabase[] = [];

function track(db: SqliteDatabase): SqliteDatabase {
  openHandles.push(db);
  return db;
}

function readPragma(db: SqliteDatabase, pragma: string): unknown {
  return db.prepare(`PRAGMA ${pragma}`).get();
}

afterEach(() => {
  for (const db of openHandles.splice(0)) {
    if (db.isOpen) {
      db.close();
    }
  }
  removeTempDirs();
});

describe("openDatabase", () => {
  it("enables WAL, foreign keys and the configured busy timeout on a file database", () => {
    const db = track(
      openDatabase({ path: join(makeTempDir(), "anton.sqlite"), busyTimeoutMs: 1234 }),
    );

    expect(readPragma(db, "journal_mode")).toEqual({ journal_mode: "wal" });
    expect(readPragma(db, "foreign_keys")).toEqual({ foreign_keys: 1 });
    expect(readPragma(db, "busy_timeout")).toEqual({ timeout: 1234 });
    expect(readPragma(db, "synchronous")).toEqual({ synchronous: 1 });
  });

  it("uses a 5 second busy timeout by default", () => {
    const db = track(openDatabase({ path: ":memory:" }));

    expect(readPragma(db, "busy_timeout")).toEqual({ timeout: 5000 });
  });

  it("keeps the memory journal for :memory: and still enforces foreign keys", () => {
    const db = track(openDatabase({ path: ":memory:" }));

    expect(readPragma(db, "journal_mode")).toEqual({ journal_mode: "memory" });
    expect(readPragma(db, "foreign_keys")).toEqual({ foreign_keys: 1 });
  });

  it("writes through a -wal file on a file database", () => {
    const path = join(makeTempDir(), "anton.sqlite");
    const db = track(openDatabase({ path }));

    db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY)");

    expect(existsSync(`${path}-wal`)).toBe(true);
  });

  it("creates a missing parent directory readable only by the owner", () => {
    const parent = join(makeTempDir(), "nested", "data");
    track(openDatabase({ path: join(parent, "anton.sqlite") }));

    expect(statSync(parent).mode & 0o777).toBe(0o700);
  });

  it("enforces foreign keys", () => {
    const db = track(openDatabase({ path: ":memory:" }));
    db.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
    db.exec("CREATE TABLE child (parent_id INTEGER NOT NULL REFERENCES parent(id))");

    expect(() => {
      db.exec("INSERT INTO child (parent_id) VALUES (42)");
    }).toThrow(/FOREIGN KEY/);
  });

  it("keeps existing data when the database is opened again", () => {
    const path = join(makeTempDir(), "anton.sqlite");
    const first = openDatabase({ path });
    first.exec("CREATE TABLE note (id INTEGER PRIMARY KEY)");
    first.exec("INSERT INTO note (id) VALUES (1)");
    first.close();

    const second = track(openDatabase({ path }));

    expect(second.prepare("SELECT id FROM note").all()).toEqual([{ id: 1 }]);
  });

  it("turns on SQLite defensive mode, which blocks writes to the schema table", () => {
    const db = track(openDatabase({ path: ":memory:" }));
    db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY)");
    db.exec("PRAGMA writable_schema = ON");

    expect(() => {
      db.exec("UPDATE sqlite_master SET name = name");
    }).toThrow(/may not be modified/);
  });
});

describe("openDatabase path validation", () => {
  const dir = () => makeTempDir();

  it.each([
    ["an empty path", () => ""],
    ["a blank path", () => "   "],
    ["a padded :memory:", () => "  :memory:"],
    ["a relative path", () => "relative/anton.sqlite"],
    ["a file: URI", () => `file:${join(dir(), "u.sqlite")}`],
    ["a file: URI for memory", () => "file:memdb?mode=memory"],
    ["a path with a query", () => join(dir(), "a.sqlite?mode=ro")],
    ["a path with a fragment", () => join(dir(), "a.sqlite#x")],
    ["a path with a NUL", () => join(dir(), "a\0.sqlite")],
    ["a path ending with a separator", () => `${dir()}/`],
  ])("rejects %s with a typed error that never echoes the value", (_label, makePath) => {
    const path = makePath();
    let thrown: unknown;
    try {
      openDatabase({ path });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DatabaseError);
    expect(thrown).toMatchObject({ code: "invalid_database_path" });
    if (path.trim() !== "") {
      expect((thrown as DatabaseError).message).not.toContain(path);
    }
  });

  it("creates nothing on disk for a rejected path", () => {
    const parent = dir();
    const path = `file:${join(parent, "x", "u.sqlite")}?mode=memory`;

    expect(() => openDatabase({ path })).toThrow(DatabaseError);
    expect(existsSync(join(parent, "x"))).toBe(false);
  });
});

describe("openDatabase file modes", () => {
  it("creates the database, -wal, -shm files and a missing parent private, whatever the umask", () => {
    const previousUmask = process.umask(0o000);
    try {
      const parent = join(makeTempDir(), "data");
      const path = join(parent, "anton.sqlite");
      const db = track(openDatabase({ path }));
      db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY)");

      expect(statSync(parent).mode & 0o777).toBe(0o700);
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        expect(statSync(file).mode & 0o777, file).toBe(0o600);
      }
    } finally {
      process.umask(previousUmask);
    }
  });

  it("leaves the permissions of an existing parent directory alone", () => {
    const parent = makeTempDir();
    chmodSync(parent, 0o755);

    track(openDatabase({ path: join(parent, "anton.sqlite") }));

    expect(statSync(parent).mode & 0o777).toBe(0o755);
  });

  it("does not change the mode of an existing database file", () => {
    const path = join(makeTempDir(), "anton.sqlite");
    track(openDatabase({ path })).close();
    chmodSync(path, 0o640);

    track(openDatabase({ path }));

    expect(statSync(path).mode & 0o777).toBe(0o640);
  });
});

describe("openDatabase failures", () => {
  it("reports a file that is not a database as a typed error without path or SQLite text", () => {
    const parent = makeTempDir();
    const path = join(parent, "anton.sqlite");
    writeFileSync(path, "not a db");

    let thrown: unknown;
    try {
      openDatabase({ path });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DatabaseError);
    expect(thrown).toMatchObject({
      code: "database_open_failed",
      message: "Could not open the database file",
    });
    const dump = inspect(thrown, { depth: null, showHidden: true });
    expect(dump).not.toContain(parent);
    expect(dump).not.toContain("not a database");
    expect((thrown as DatabaseError).cause).toEqual({ name: "Error", code: "ERR_SQLITE_ERROR" });
  });

  it("reports an unusable parent directory as a typed error", () => {
    const parent = makeTempDir();
    const blocker = join(parent, "blocker");
    writeFileSync(blocker, "");

    expect(() => openDatabase({ path: join(blocker, "anton.sqlite") })).toThrow(
      expect.objectContaining({ code: "database_open_failed" }),
    );
  });
});
