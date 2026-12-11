import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseError } from "../errors.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import {
  makeTempDir,
  removeTempDirs,
  schemaSnapshot,
  writeMigrationFiles,
} from "../test-helpers.js";
import { BACKUPS_TO_KEEP, MAX_BACKUPS } from "./backup-database.js";
import { migrateDatabase } from "./migrate-database.js";

const FIXED_NOW = new Date("2026-03-04T05:06:07.089Z");
const CREATE_ITEMS = "CREATE TABLE items (id INTEGER PRIMARY KEY);";
const CREATE_NOTES = "CREATE TABLE notes (id INTEGER PRIMARY KEY);";

const openHandles: SqliteDatabase[] = [];

function track(db: SqliteDatabase): SqliteDatabase {
  openHandles.push(db);
  return db;
}

function openFileDatabase(dir = makeTempDir()): { db: SqliteDatabase; dir: string } {
  return { db: track(openDatabase({ path: join(dir, "anton.sqlite") })), dir };
}

function appliedVersions(db: SqliteDatabase): number[] {
  return db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => Number(row["version"]));
}

function setModifiedTime(path: string, at: Date): void {
  utimesSync(path, at, at);
}

function captureError(action: () => unknown): DatabaseError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(DatabaseError);
    return error as DatabaseError;
  }
  return expect.unreachable("expected the call to throw");
}

afterEach(() => {
  for (const db of openHandles.splice(0)) {
    if (db.isOpen) {
      db.close();
    }
  }
  removeTempDirs();
});

describe.each([
  ["in-memory", () => track(openDatabase({ path: ":memory:" }))],
  ["file", () => openFileDatabase().db],
])("migrateDatabase on a %s database", (_label, createDb) => {
  it("migrates a fresh database and records version, name, checksum and time", () => {
    const db = createDb();

    const result = migrateDatabase(db, { now: () => FIXED_NOW });

    expect(result.applied).toEqual([
      { version: 1, name: "conversations_and_messages" },
      { version: 2, name: "runs" },
      { version: 3, name: "tool_executions" },
      { version: 4, name: "note_index" },
      { version: 5, name: "memories" },
      { version: 6, name: "retrieval" },
      { version: 7, name: "policy_decisions" },
      { version: 8, name: "approvals" },
      { version: 9, name: "audit_events" },
      { version: 10, name: "client_auth" },
      { version: 11, name: "jobs" },
      { version: 12, name: "event_dedupe" },
      { version: 13, name: "job_retry" },
      { version: 14, name: "schedules" },
      { version: 15, name: "notifications" },
      { version: 16, name: "mcp_pins" },
      { version: 17, name: "push_subscriptions" },
      { version: 18, name: "integration_settings" },
      { version: 19, name: "sync_cursors" },
      { version: 20, name: "audit_job_events" },
      { version: 21, name: "telegram" },
    ]);
    expect(result.backupPath).toBeUndefined();
    const row = db.prepare("SELECT * FROM schema_migrations").get();
    expect(row).toMatchObject({
      version: 1,
      name: "conversations_and_messages",
      applied_at: "2026-03-04T05:06:07.089Z",
    });
    expect(String(row?.["checksum"])).toMatch(/^[0-9a-f]{64}$/);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'messages'").get(),
    ).toBeDefined();
  });

  it("is a no-op the second time", () => {
    const db = createDb();
    migrateDatabase(db);
    const before = schemaSnapshot(db);

    const result = migrateDatabase(db);

    expect(result).toEqual({ applied: [] });
    expect(schemaSnapshot(db)).toEqual(before);
  });

  it("rolls back a failing migration completely and names it", () => {
    const db = createDb();
    const dir = writeMigrationFiles({
      "0001_items.sql": CREATE_ITEMS,
      "0002_broken.sql": `${CREATE_NOTES} INSERT INTO missing_table VALUES (1);`,
    });
    migrateDatabase(db, { migrationsDir: writeMigrationFiles({ "0001_items.sql": CREATE_ITEMS }) });
    const before = schemaSnapshot(db);

    const error = captureError(() => migrateDatabase(db, { migrationsDir: dir }));

    expect(error.code).toBe("migration_failed");
    expect(error.message).toBe("Migration 0002_broken failed");
    expect(error.cause).toEqual({ name: "Error", code: "ERR_SQLITE_ERROR" });
    expect(schemaSnapshot(db)).toEqual(before);
    expect(appliedVersions(db)).toEqual([1]);
    expect(db.isTransaction).toBe(false);
  });

  it("rejects a migration with its own COMMIT before running anything", () => {
    const db = createDb();
    const dir = writeMigrationFiles({
      "0001_sneaky.sql": `${CREATE_ITEMS} COMMIT; ${CREATE_NOTES}`,
    });

    const error = captureError(() => migrateDatabase(db, { migrationsDir: dir }));

    expect(error.code).toBe("invalid_migration_files");
    expect(error.message).toContain("0001_sneaky.sql");
    expect(error.message).toContain("COMMIT");
    expect(schemaSnapshot(db)).toEqual([]);
    expect(db.isTransaction).toBe(false);
  });

  it.each([
    ["COMMIT then BEGIN", "CREATE TABLE a(x); COMMIT; BEGIN; CREATE TABLE b(x);"],
    ["COMMIT without BEGIN", "CREATE TABLE a(x); COMMIT; CREATE TABLE b(x);"],
  ])("stops the %s bypass at load, with nothing applied and no backup", (_label, bypassSql) => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: writeMigrationFiles({ "0001_items.sql": CREATE_ITEMS }) });
    const before = schemaSnapshot(db);

    const error = captureError(() =>
      migrateDatabase(db, {
        migrationsDir: writeMigrationFiles({
          "0001_items.sql": CREATE_ITEMS,
          "0002_bypass.sql": bypassSql,
        }),
        now: () => FIXED_NOW,
      }),
    );

    expect(error.code).toBe("invalid_migration_files");
    expect(schemaSnapshot(db)).toEqual(before);
    expect(appliedVersions(db)).toEqual([1]);
    expect(existsSync(join(dir, "backups"))).toBe(false);
    expect(db.isTransaction).toBe(false);
  });

  it("applies a migration with a trigger that has inner semicolons and a CASE", () => {
    const db = createDb();
    const dir = writeMigrationFiles({
      "0001_trigger.sql": `
        CREATE TABLE items (id INTEGER PRIMARY KEY);
        CREATE TABLE audit (id INTEGER, kind TEXT);
        CREATE TRIGGER items_audit AFTER INSERT ON items
        BEGIN
          INSERT INTO audit (id, kind) VALUES (NEW.id, CASE WHEN NEW.id > 10 THEN 'big' ELSE 'small' END);
          UPDATE audit SET kind = kind WHERE id = NEW.id;
        END;
        CREATE INDEX audit_by_id ON audit (id);
      `,
    });

    migrateDatabase(db, { migrationsDir: dir });
    db.exec("INSERT INTO items (id) VALUES (50)");

    expect(db.prepare("SELECT kind FROM audit").all()).toEqual([{ kind: "big" }]);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'audit_by_id'").get(),
    ).toBeDefined();
  });

  it("applies a migration file that starts with a BOM and uses CRLF", () => {
    const db = createDb();
    const dir = writeMigrationFiles({
      "0001_bom.sql": Buffer.from("\uFEFFCREATE TABLE items (id INTEGER PRIMARY KEY);\r\n", "utf8"),
    });

    migrateDatabase(db, { migrationsDir: dir });

    expect(appliedVersions(db)).toEqual([1]);
  });

  it("reports a schema_migrations table of the wrong shape as a typed error", () => {
    const db = createDb();
    db.exec("CREATE TABLE schema_migrations (id INTEGER)");

    const error = captureError(() => migrateDatabase(db));

    expect(error.code).toBe("migration_failed");
    expect(error.message).toBe("Could not read schema_migrations");
    expect(error.cause).toEqual({ name: "Error", code: "ERR_SQLITE_ERROR" });
  });

  it("refuses a changed migration, applying nothing", () => {
    const db = createDb();
    migrateDatabase(db, { migrationsDir: writeMigrationFiles({ "0001_items.sql": CREATE_ITEMS }) });
    const before = schemaSnapshot(db);
    const dir = writeMigrationFiles({
      "0001_items.sql": "CREATE TABLE items (id INTEGER PRIMARY KEY, extra TEXT);",
      "0002_notes.sql": CREATE_NOTES,
    });

    const error = captureError(() => migrateDatabase(db, { migrationsDir: dir }));

    expect(error.code).toBe("checksum_mismatch");
    expect(error.message).toContain("0001_items");
    expect(schemaSnapshot(db)).toEqual(before);
  });

  it("refuses a database that is ahead of the known migrations", () => {
    const db = createDb();
    migrateDatabase(db, {
      migrationsDir: writeMigrationFiles({
        "0001_items.sql": CREATE_ITEMS,
        "0002_notes.sql": CREATE_NOTES,
      }),
    });

    const error = captureError(() =>
      migrateDatabase(db, {
        migrationsDir: writeMigrationFiles({ "0001_items.sql": CREATE_ITEMS }),
      }),
    );

    expect(error.code).toBe("database_ahead");
    expect(error.message).toContain("0002");
  });

  it("refuses an unapplied migration older than an applied one", () => {
    const db = createDb();
    const dir = writeMigrationFiles({
      "0001_items.sql": CREATE_ITEMS,
      "0002_notes.sql": CREATE_NOTES,
    });
    migrateDatabase(db, { migrationsDir: dir });
    db.exec("DELETE FROM schema_migrations WHERE version = 1");

    const error = captureError(() => migrateDatabase(db, { migrationsDir: dir }));

    expect(error.code).toBe("out_of_order");
    expect(error.message).toContain("0001_items");
  });

  it("skips a migration another process applied after planning", () => {
    const db = createDb();
    const dir = writeMigrationFiles({ "0001_items.sql": CREATE_ITEMS });
    migrateDatabase(db, { migrationsDir: dir });

    expect(migrateDatabase(db, { migrationsDir: dir }).applied).toEqual([]);
    expect(appliedVersions(db)).toEqual([1]);
  });

  it("keeps SQL contents out of error messages and inspected errors", () => {
    const db = createDb();
    const canary = "CANARY-secret-value-8c1f";
    const dir = writeMigrationFiles({
      "0001_leaky.sql": `${CREATE_ITEMS} INSERT INTO items (id) VALUES ('${canary}'); INSERT INTO nowhere VALUES ('${canary}');`,
    });

    const error = captureError(() => migrateDatabase(db, { migrationsDir: dir }));

    expect(error.message).not.toContain(canary);
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain(canary);
  });
});

describe("migrateDatabase backups", () => {
  const firstOnly = () => writeMigrationFiles({ "0001_items.sql": CREATE_ITEMS });
  const firstAndSecond = () =>
    writeMigrationFiles({ "0001_items.sql": CREATE_ITEMS, "0002_notes.sql": CREATE_NOTES });
  const failingSecond = () =>
    writeMigrationFiles({
      "0001_items.sql": CREATE_ITEMS,
      "0002_notes.sql": "INSERT INTO missing_table VALUES (1);",
    });

  it("backs up a populated file database before applying a pending migration", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    db.exec("INSERT INTO items (id) VALUES (42)");

    const result = migrateDatabase(db, { migrationsDir: firstAndSecond(), now: () => FIXED_NOW });

    expect(result.backupPath).toBe(
      join(realpathSync(dir), "backups", "anton-20260304T050607089Z-before-0002.sqlite"),
    );
    const backup = track(new DatabaseSync(result.backupPath ?? "", { readOnly: true }));
    expect(backup.prepare("SELECT id FROM items").all()).toEqual([{ id: 42 }]);
    expect(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'notes'").get()).toBe(
      undefined,
    );
    expect(appliedVersions(db)).toEqual([1, 2]);
  });

  it("takes no backup for a fresh database, a no-op run or an in-memory database", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    migrateDatabase(db, { migrationsDir: firstOnly() });
    expect(existsSync(join(dir, "backups"))).toBe(false);

    const memory = track(openDatabase({ path: ":memory:" }));
    migrateDatabase(memory, { migrationsDir: firstOnly() });
    expect(migrateDatabase(memory, { migrationsDir: firstAndSecond() }).backupPath).toBeUndefined();
  });

  it("takes no backup when validation fails", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });

    const error = captureError(() =>
      migrateDatabase(db, {
        migrationsDir: writeMigrationFiles({
          "0001_items.sql": "CREATE TABLE changed (id INTEGER);",
          "0002_notes.sql": CREATE_NOTES,
        }),
      }),
    );

    expect(error.code).toBe("checksum_mismatch");
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });

  it("aborts without touching the database when the backup fails", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const blockingFile = join(dir, "not-a-directory");
    writeFileSync(blockingFile, "");
    const before = schemaSnapshot(db);

    const error = captureError(() =>
      migrateDatabase(db, { migrationsDir: firstAndSecond(), backupDir: blockingFile }),
    );

    expect(error.code).toBe("backup_failed");
    expect(error.message).toBe("Backup before migration 0002 failed");
    expect(schemaSnapshot(db)).toEqual(before);
    expect(appliedVersions(db)).toEqual([1]);
  });

  it("keeps the newest backups by modification time, not by name, and leaves other files alone", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    // A lower number in the name means a NEWER file, so name order and age disagree.
    const oldNames = Array.from(
      { length: BACKUPS_TO_KEEP + 2 },
      (_, index) => `anton-2026010${String(index + 1)}T000000000Z-before-0002.sqlite`,
    );
    oldNames.forEach((name, index) => {
      writeFileSync(join(backupDir, name), "");
      setModifiedTime(join(backupDir, name), new Date(Date.UTC(2026, 0, 20 - index)));
    });
    const bystanders = ["notes.txt", "anton-latest.sqlite", "anton-20260101T000000000Z.sqlite"];
    for (const name of bystanders) {
      writeFileSync(join(backupDir, name), "");
      setModifiedTime(join(backupDir, name), new Date(Date.UTC(2020, 0, 1)));
    }

    const result = migrateDatabase(db, { migrationsDir: firstAndSecond(), now: () => FIXED_NOW });

    const remaining = readdirSync(backupDir).sort();
    const keptBackups = remaining.filter((name) => /^anton-\d{8}T\d{9}Z-before-/.test(name));
    expect(keptBackups).toHaveLength(BACKUPS_TO_KEEP);
    expect(keptBackups).toContain("anton-20260304T050607089Z-before-0002.sqlite");
    expect(keptBackups).toEqual(
      expect.arrayContaining([...oldNames.slice(0, BACKUPS_TO_KEEP - 1)]),
    );
    expect(keptBackups).not.toContain(oldNames[BACKUPS_TO_KEEP]);
    for (const name of bystanders) {
      expect(remaining).toContain(name);
    }
    expect(result.retentionFailed).toBeUndefined();
  });

  it("keeps the backup it just took even when the clock is wrong", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    for (let day = 1; day <= BACKUPS_TO_KEEP; day += 1) {
      const path = join(backupDir, `anton-2026010${String(day)}T000000000Z-before-0002.sqlite`);
      writeFileSync(path, "");
      setModifiedTime(path, new Date(Date.UTC(2026, 0, day)));
    }

    const result = migrateDatabase(db, {
      migrationsDir: firstAndSecond(),
      now: () => new Date(0),
    });

    expect(result.backupPath).toBeDefined();
    expect(existsSync(result.backupPath ?? "")).toBe(true);
    expect(readdirSync(backupDir)).toHaveLength(BACKUPS_TO_KEEP);
    expect(appliedVersions(db)).toEqual([1, 2]);
  });

  it("does not prune when the migration fails", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    const oldCount = BACKUPS_TO_KEEP + 2;
    for (let day = 1; day <= oldCount; day += 1) {
      const path = join(backupDir, `anton-2026010${String(day)}T000000000Z-before-0002.sqlite`);
      writeFileSync(path, "");
      setModifiedTime(path, new Date(Date.UTC(2026, 0, day)));
    }

    const error = captureError(() =>
      migrateDatabase(db, { migrationsDir: failingSecond(), now: () => FIXED_NOW }),
    );

    expect(error.code).toBe("migration_failed");
    expect(readdirSync(backupDir)).toHaveLength(oldCount + 1);
  });

  it("never keeps more than MAX_BACKUPS during a crash loop of failing starts", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const brokenDir = failingSecond();
    const backupDir = join(dir, "backups");

    for (let start = 0; start < MAX_BACKUPS + 5; start += 1) {
      // A frozen clock also exercises the name collisions.
      captureError(() => migrateDatabase(db, { migrationsDir: brokenDir, now: () => FIXED_NOW }));
      expect(readdirSync(backupDir).length).toBeLessThanOrEqual(MAX_BACKUPS);
    }

    expect(readdirSync(backupDir)).toHaveLength(MAX_BACKUPS);
  });

  it("removes the oldest backups beyond the cap before taking a new one", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    const names = Array.from(
      { length: MAX_BACKUPS + 3 },
      (_, index) =>
        `anton-202601${String(index + 1).padStart(2, "0")}T000000000Z-before-0002.sqlite`,
    );
    names.forEach((name, index) => {
      writeFileSync(join(backupDir, name), "");
      setModifiedTime(join(backupDir, name), new Date(Date.UTC(2026, 0, index + 1)));
    });

    captureError(() =>
      migrateDatabase(db, { migrationsDir: failingSecond(), now: () => FIXED_NOW }),
    );

    const remaining = readdirSync(backupDir);
    expect(remaining).toHaveLength(MAX_BACKUPS);
    expect(remaining).toContain("anton-20260304T050607089Z-before-0002.sqlite");
    // The newest old backups survive, the oldest are gone.
    expect(remaining).toContain(names.at(-1));
    expect(remaining).not.toContain(names[0]);
  });

  it("gives colliding backups distinct names instead of failing", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const options = { migrationsDir: failingSecond(), now: () => FIXED_NOW };

    for (let run = 0; run < 3; run += 1) {
      captureError(() => migrateDatabase(db, options));
    }

    expect(readdirSync(join(dir, "backups")).sort()).toEqual([
      "anton-20260304T050607089Z-before-0002-2.sqlite",
      "anton-20260304T050607089Z-before-0002-3.sqlite",
      "anton-20260304T050607089Z-before-0002.sqlite",
    ]);
  });

  it("still succeeds, and says so, when old backups cannot be pruned", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    for (let day = 1; day <= BACKUPS_TO_KEEP; day += 1) {
      const path = join(backupDir, `anton-2026010${String(day)}T000000000Z-before-0002.sqlite`);
      writeFileSync(path, "");
      setModifiedTime(path, new Date(Date.UTC(2026, 0, day + 10)));
    }
    // A directory with a backup-like name cannot be unlinked.
    const stuck = join(backupDir, "anton-20250101T000000000Z-before-0002.sqlite");
    mkdirSync(stuck);
    setModifiedTime(stuck, new Date(Date.UTC(2025, 0, 1)));

    const result = migrateDatabase(db, { migrationsDir: firstAndSecond(), now: () => FIXED_NOW });

    expect(result.applied).toEqual([{ version: 2, name: "notes" }]);
    expect(result.retentionFailed).toBe(true);
    expect(result.backupPath).toBeDefined();
    expect(existsSync(result.backupPath ?? "")).toBe(true);
    expect(appliedVersions(db)).toEqual([1, 2]);
  });

  it("creates backups readable only by the owner, whatever the umask", () => {
    const previousUmask = process.umask(0o000);
    try {
      const { db, dir } = openFileDatabase();
      migrateDatabase(db, { migrationsDir: firstOnly() });

      const result = migrateDatabase(db, { migrationsDir: firstAndSecond() });

      expect(statSync(result.backupPath ?? "").mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "backups")).mode & 0o777).toBe(0o700);
    } finally {
      process.umask(previousUmask);
    }
  });

  it("keeps file paths out of the cause of a failed backup", () => {
    const { db, dir } = openFileDatabase();
    migrateDatabase(db, { migrationsDir: firstOnly() });
    const blockingFile = join(dir, "not-a-directory");
    writeFileSync(blockingFile, "");

    const error = captureError(() =>
      migrateDatabase(db, { migrationsDir: firstAndSecond(), backupDir: blockingFile }),
    );

    expect(error.cause).toMatchObject({ name: "Error" });
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain(dir);
  });
});

describe("migrateDatabase on the real migrations", () => {
  it("creates the conversations and messages schema", () => {
    const db = track(openDatabase({ path: ":memory:" }));

    migrateDatabase(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row["name"]);
    expect(tables).toEqual(
      expect.arrayContaining(["conversations", "messages", "schema_migrations"]),
    );
  });

  it("rejects running inside a transaction", () => {
    const db = track(openDatabase({ path: ":memory:" }));
    db.exec("BEGIN");

    expect(captureError(() => migrateDatabase(db)).code).toBe("transaction_misuse");
  });
});
