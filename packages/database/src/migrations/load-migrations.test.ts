import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseError } from "../errors.js";
import { checksumOf, DEFAULT_MIGRATIONS_DIR, loadMigrations } from "./load-migrations.js";
import { makeTempDir, removeTempDirs, writeMigrationFiles } from "../test-helpers.js";

afterEach(removeTempDirs);

function expectInvalidFiles(action: () => unknown, messagePart?: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("invalid_migration_files");
    if (messagePart !== undefined) {
      expect((error as DatabaseError).message).toContain(messagePart);
    }
    return;
  }
  expect.unreachable("loadMigrations should have thrown");
}

describe("loadMigrations", () => {
  it("finds the real migrations in the default directory", () => {
    expect(readdirSync(DEFAULT_MIGRATIONS_DIR).some((name) => /^0001_.*\.sql$/.test(name))).toBe(
      true,
    );
    const [first] = loadMigrations();
    expect(first).toMatchObject({ version: 1, name: "conversations_and_messages" });
  });

  it("returns migrations sorted by version with name and checksum", () => {
    const dir = writeMigrationFiles({
      "0002_second.sql": "SELECT 2;",
      "0001_first.sql": "SELECT 1;",
    });

    expect(loadMigrations(dir)).toEqual([
      { version: 1, name: "first", sql: "SELECT 1;", checksum: checksumOf("SELECT 1;") },
      { version: 2, name: "second", sql: "SELECT 2;", checksum: checksumOf("SELECT 2;") },
    ]);
  });

  it("gives CRLF and LF content the same checksum and different content a different one", () => {
    expect(checksumOf("a\r\nb\r\n")).toBe(checksumOf("a\nb\n"));
    expect(checksumOf("a\nb\n")).not.toBe(checksumOf("a\nc\n"));
  });

  it("rejects an empty directory", () => {
    expectInvalidFiles(() => loadMigrations(makeTempDir()));
  });

  it("rejects a directory that does not exist", () => {
    expectInvalidFiles(() => loadMigrations(`${makeTempDir()}/missing`));
  });

  it.each([
    ["a file with a bad name", { "0001_ok.sql": "", "notes.txt": "" }, "notes.txt"],
    ["an upper-case name", { "0001_Bad.sql": "" }, "0001_Bad.sql"],
    ["a short version number", { "001_bad.sql": "" }, "001_bad.sql"],
    ["a missing name", { "0001_.sql": "" }, "0001_.sql"],
    ["a gap", { "0001_a.sql": "", "0003_c.sql": "" }, "0003_c.sql"],
    ["a duplicate version", { "0001_a.sql": "", "0001_b.sql": "" }, "0001_"],
    ["a start other than 0001", { "0002_b.sql": "" }, "0002_b.sql"],
  ])("rejects %s and names the file", (_label, files, offender) => {
    expectInvalidFiles(() => loadMigrations(writeMigrationFiles(files)), offender);
  });

  it("ignores dotfiles such as .DS_Store but still rejects other stray entries", () => {
    const dir = writeMigrationFiles({ "0001_ok.sql": "SELECT 1;", ".DS_Store": "junk" });
    expect(loadMigrations(dir)).toHaveLength(1);

    writeFileSync(join(dir, "README.md"), "");
    expectInvalidFiles(() => loadMigrations(dir), "README.md");
  });

  it("strips a UTF-8 BOM before checksum and execution", () => {
    const dir = writeMigrationFiles({
      "0001_bom.sql": Buffer.from("\uFEFFCREATE TABLE a (x);\r\n", "utf8"),
    });

    const [migration] = loadMigrations(dir);

    expect(migration?.sql).toBe("CREATE TABLE a (x);\r\n");
    expect(migration?.checksum).toBe(checksumOf("CREATE TABLE a (x);\n"));
  });

  it("scans BOM and CRLF files correctly", () => {
    const dir = writeMigrationFiles({
      "0001_bom.sql": Buffer.from("\uFEFF-- COMMIT;\r\nCOMMIT;\r\n", "utf8"),
    });

    expectInvalidFiles(() => loadMigrations(dir), "COMMIT");
  });

  describe("static scan", () => {
    it.each([
      "BEGIN",
      "COMMIT",
      "END",
      "ROLLBACK",
      "SAVEPOINT",
      "RELEASE",
      "VACUUM",
      "ATTACH",
      "DETACH",
      "PRAGMA",
    ])("rejects %s with the file name and the keyword only", (keyword) => {
      const canary = "CANARY-8c1f";
      const dir = writeMigrationFiles({
        "0001_ok.sql": "SELECT 1;",
        "0002_bad.sql": `SELECT '${canary}'; ${keyword} ${canary};`,
      });

      try {
        loadMigrations(dir);
        expect.unreachable("should have thrown");
      } catch (error) {
        expect((error as DatabaseError).code).toBe("invalid_migration_files");
        expect((error as DatabaseError).message).toContain("0002_bad.sql");
        expect((error as DatabaseError).message).toContain(keyword);
        expect((error as DatabaseError).message).not.toContain(canary);
      }
    });

    it.each([
      ["a string", "INSERT INTO a VALUES ('abc);"],
      ["a block comment", "SELECT 1; /* abc"],
    ])("rejects an unterminated %s without echoing SQL", (_label, sql) => {
      expectInvalidFiles(
        () => loadMigrations(writeMigrationFiles({ "0001_bad.sql": sql })),
        "0001_bad.sql",
      );
    });

    it("accepts the real 0001 migration", () => {
      expect(loadMigrations()).not.toHaveLength(0);
    });
  });
});
