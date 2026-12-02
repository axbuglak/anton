import { describe, expect, it } from "vitest";
import { scanMigrationSql } from "./scan-migration-sql.js";

const FORBIDDEN_KEYWORDS = [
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
];

const TRIGGER_WITH_CASE = `
CREATE TRIGGER items_audit AFTER INSERT ON items
WHEN CASE WHEN NEW.id > 0 THEN 1 ELSE 0 END
BEGIN
  INSERT INTO audit (id, kind) VALUES (NEW.id, CASE WHEN NEW.id > 10 THEN 'big' ELSE 'small' END);
  UPDATE items SET id = id WHERE id = NEW.id;
END;
CREATE INDEX items_by_id ON items (id);
`;

describe("scanMigrationSql", () => {
  it.each(FORBIDDEN_KEYWORDS)("rejects a statement starting with %s", (keyword) => {
    expect(scanMigrationSql(`CREATE TABLE a (x); ${keyword} x;`)).toEqual({
      kind: "forbidden_statement",
      keyword,
    });
  });

  it("matches keywords in any case and reports them in upper case", () => {
    expect(scanMigrationSql("create table a (x); commit;")).toEqual({
      kind: "forbidden_statement",
      keyword: "COMMIT",
    });
  });

  it("rejects a forbidden statement in the first position, after comments and whitespace", () => {
    expect(scanMigrationSql("-- header\n /* more */\n\n  PRAGMA foreign_keys = OFF;")).toEqual({
      kind: "forbidden_statement",
      keyword: "PRAGMA",
    });
  });

  it("rejects the COMMIT-then-BEGIN bypass", () => {
    expect(scanMigrationSql("CREATE TABLE a(x); COMMIT; BEGIN; CREATE TABLE b(x);")).toEqual({
      kind: "forbidden_statement",
      keyword: "COMMIT",
    });
  });

  it("rejects END TRANSACTION", () => {
    expect(scanMigrationSql("END TRANSACTION;")).toEqual({
      kind: "forbidden_statement",
      keyword: "END",
    });
  });

  it.each([
    ["a column named end in quotes", 'CREATE TABLE a ("end" TEXT, "begin" TEXT);'],
    ["a column named end in brackets", "CREATE TABLE a ([end] TEXT);"],
    ["a column named end in backticks", "CREATE TABLE a (`commit` TEXT);"],
    ["a string literal", "INSERT INTO a VALUES ('COMMIT; BEGIN;');"],
    ["a string with an escaped quote", "INSERT INTO a VALUES ('it''s; COMMIT; ok');"],
    ["a line comment", "-- COMMIT;\nCREATE TABLE a (x);"],
    ["a block comment", "/* BEGIN; COMMIT; */ CREATE TABLE a (x);"],
    ["a line comment at the end without newline", "CREATE TABLE a (x); -- COMMIT"],
    ["a quoted identifier with an escaped quote", 'CREATE TABLE a ("x"";COMMIT" TEXT);'],
    ["the middle of a statement", "INSERT INTO a SELECT x FROM b WHERE y = 'z' AND end_at > 1;"],
    ["a longer word that starts with it", "CREATE TABLE a (x); COMMITTED_ROWS;"],
  ])("accepts a forbidden keyword inside %s", (_label, sql) => {
    // The last case is not valid SQL but is not a forbidden statement either.
    expect(scanMigrationSql(sql)).toBeUndefined();
  });

  it("accepts an empty file and a comment-only file", () => {
    expect(scanMigrationSql("")).toBeUndefined();
    expect(scanMigrationSql("-- nothing here\n;;")).toBeUndefined();
  });

  it("accepts a CREATE TRIGGER with inner semicolons and CASE ... END", () => {
    expect(scanMigrationSql(TRIGGER_WITH_CASE)).toBeUndefined();
  });

  it("accepts CREATE TEMP TRIGGER and IF NOT EXISTS", () => {
    const sql = "CREATE TEMP TRIGGER IF NOT EXISTS t AFTER INSERT ON a BEGIN SELECT 1; END;";
    expect(scanMigrationSql(sql)).toBeUndefined();
  });

  it("rejects a forbidden statement right after a trigger", () => {
    const sql = "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; SELECT 2; END; COMMIT;";
    expect(scanMigrationSql(sql)).toEqual({ kind: "forbidden_statement", keyword: "COMMIT" });
  });

  it("ends a trigger only at END, not at the END of a CASE", () => {
    const sql =
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT CASE WHEN 1 THEN 2 END; SELECT 3; END; ROLLBACK;";
    expect(scanMigrationSql(sql)).toEqual({ kind: "forbidden_statement", keyword: "ROLLBACK" });
  });

  it.each([
    ["string", "INSERT INTO a VALUES ('abc);"],
    ["comment", "CREATE TABLE a (x); /* never closed"],
    ["identifier", 'CREATE TABLE a ("never closed);'],
    ["identifier", "CREATE TABLE a ([never closed);"],
    ["identifier", "CREATE TABLE a (`never closed);"],
    ["trigger", "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1;"],
    ["trigger", "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT CASE WHEN 1 THEN 2 END;"],
  ])("rejects an unterminated %s", (construct, sql) => {
    expect(scanMigrationSql(sql)).toEqual({ kind: "unterminated", construct });
  });

  it("accepts a trigger whose closing END has no semicolon at the end of the file", () => {
    expect(
      scanMigrationSql(
        "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT CASE WHEN 1 THEN 2 END; END",
      ),
    ).toBeUndefined();
  });

  it("scans a file with CRLF line endings and a line comment ended by CRLF", () => {
    expect(scanMigrationSql("-- COMMIT;\r\nCREATE TABLE a (x);\r\nCOMMIT;\r\n")).toEqual({
      kind: "forbidden_statement",
      keyword: "COMMIT",
    });
    expect(scanMigrationSql("-- COMMIT;\r\nCREATE TABLE a (x);\r\n")).toBeUndefined();
  });
});
