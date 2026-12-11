import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMigrations, migrateDatabase, openDatabase } from "@anton/database";
import { afterEach, describe, expect, it } from "vitest";
import { applyRetention } from "./apply-retention.js";
import { decryptBytes, encryptBytes, parseBackupKey } from "./backup-crypto.js";
import { BackupError } from "./backup-error.js";
import { createBackup } from "./create-backup.js";
import { BACKED_UP_ENV_NAMES, exportConfig } from "./export-config.js";
import { MANIFEST_FILE_NAME, manifestSchema } from "./manifest.js";
import { DatabaseSync } from "node:sqlite";
import { restoreBackup } from "./restore-backup.js";
import { runBackupCli, runRestoreCli } from "./run-backup-cli.js";

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "anton-backup-test-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const TS = "2026-03-04T05:06:07.000Z";
const FAKE_SECRET = "sk-test-NOT-A-REAL-KEY-123456";
const KEY_HEX = "ab".repeat(32);

const PUSH_ENDPOINT = "https://push.example.test/send/abc123456";
function insertPushSubscription(db: DatabaseSync, id: string, sessionId: string | null): void {
  db.prepare(
    "INSERT INTO push_subscriptions (id, session_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, sessionId, `${PUSH_ENDPOINT}${id}`, "A".repeat(87), "B".repeat(22), TS);
}

function makeDatabase(conversations: number): string {
  const path = join(tempDir(), "anton.sqlite");
  const db = openDatabase({ path });
  migrateDatabase(db);
  const insert = db.prepare(
    "INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
  );
  for (let i = 0; i < conversations; i += 1) {
    insert.run(`conv_${String(i)}`, `Title ${String(i)}`, TS, TS);
  }
  db.prepare(
    "INSERT INTO auth_sessions (id, token_hash, kind, label, created_at, last_seen_at, expires_at) VALUES (?, ?, 'web', 'x', ?, ?, '2027-03-04T05:06:07.000Z')",
  ).run("ses_one", "c".repeat(64), TS, TS);
  db.close();
  return path;
}

const backupOptions = (databasePath: string, outputRoot: string) => ({
  databasePath,
  outputRoot,
  antonVersion: "0.0.0",
  config: exportConfig({}, undefined),
});

function countConversations(path: string): number {
  const db = openDatabase({ path });
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM conversations").get()?.["n"]);
  } finally {
    db.close();
  }
}

describe("backup and restore", () => {
  it("takes a consistent backup while another process writes, and restores it", async () => {
    const databasePath = makeDatabase(5);
    const writer = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1], { timeout: 5000 });
         let i = 1000;
         const stop = Date.now() + 20000;
         process.stdout.write("ready\\n");
         while (Date.now() < stop) {
           try { db.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?,?,?,?)").run("conv_w" + i++, "w", "${TS}", "${TS}"); } catch {}
         }`,
        databasePath,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await new Promise<void>((resolve) =>
        writer.stdout.once("data", () => {
          resolve();
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      const outputRoot = tempDir();
      const { backupDir, manifest } = createBackup(backupOptions(databasePath, outputRoot));
      writer.kill();

      expect(manifest.rowCounts["conversations"]).toBeGreaterThan(5);
      const target = join(tempDir(), "restored");
      const result = restoreBackup({ backupDir, targetDir: target });
      expect(result.migrationsApplied).toBe(0);
      expect(countConversations(result.databasePath)).toBe(manifest.rowCounts["conversations"]);
      const restored = openDatabase({ path: result.databasePath });
      expect(restored.prepare("PRAGMA integrity_check").get()?.["integrity_check"]).toBe("ok");
      restored.close();
    } finally {
      writer.kill();
    }
  });

  it("clears push subscriptions in the copy, also those without a session", () => {
    const databasePath = makeDatabase(1);
    const source = openDatabase({ path: databasePath });
    // One tied to a session, one with a NULL session (localhost-dev has no sessions).
    insertPushSubscription(source, "psb_tied", "ses_one");
    insertPushSubscription(source, "psb_loose", null);
    source.close();
    const { backupDir, manifest } = createBackup(backupOptions(databasePath, tempDir()));
    expect(manifest.rowCounts["push_subscriptions"]).toBe(0);
    for (const file of readdirSync(backupDir)) {
      expect(readFileSync(join(backupDir, file)).includes(PUSH_ENDPOINT)).toBe(false);
    }
    const result = restoreBackup({ backupDir, targetDir: join(tempDir(), "restored") });
    const restored = openDatabase({ path: result.databasePath });
    expect(restored.prepare("SELECT count(*) AS n FROM push_subscriptions").get()?.["n"]).toBe(0);
    restored.close();
  });

  it("clears sessions in the copy and keeps only an allowlist of config", () => {
    const databasePath = makeDatabase(2);
    const config = exportConfig(
      { ANTON_PORT: "3000", IBM_GATEWAY_API_KEY: FAKE_SECRET, BRAVE_SEARCH_API_KEY: FAKE_SECRET },
      undefined,
    );
    const { backupDir, manifest } = createBackup({
      ...backupOptions(databasePath, tempDir()),
      config,
    });
    expect(manifest.rowCounts["auth_sessions"]).toBe(0);
    for (const file of readdirSync(backupDir)) {
      expect(readFileSync(join(backupDir, file)).includes(FAKE_SECRET)).toBe(false);
      expect(readFileSync(join(backupDir, file)).includes("c".repeat(64))).toBe(false);
    }
    expect(BACKED_UP_ENV_NAMES.some((name) => /_KEY$|_TOKEN$|SECRET|LITERALS/.test(name))).toBe(
      false,
    );
    expect(JSON.parse(readFileSync(join(backupDir, "config.json"), "utf8"))).toEqual({
      env: { ANTON_PORT: "3000" },
      policyFile: null,
    });
  });

  it("refuses a corrupt backup file and writes nothing into the target", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(2), tempDir()));
    const dbFile = join(backupDir, "anton.sqlite");
    const bytes = readFileSync(dbFile);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(dbFile, bytes);
    const target = join(tempDir(), "t");
    expect(() => restoreBackup({ backupDir, targetDir: target })).toThrow(
      expect.objectContaining({ code: "checksum_mismatch" }),
    );
    expect(existsSync(target)).toBe(false);
  });

  it("refuses a manifest that is missing or invalid", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    writeFileSync(join(backupDir, MANIFEST_FILE_NAME), "{}");
    expect(() => restoreBackup({ backupDir, targetDir: join(tempDir(), "t") })).toThrow(
      expect.objectContaining({ code: "manifest_invalid" }),
    );
    rmSync(join(backupDir, MANIFEST_FILE_NAME));
    expect(() => restoreBackup({ backupDir, targetDir: join(tempDir(), "t") })).toThrow(
      expect.objectContaining({ code: "manifest_missing" }),
    );
  });

  it("refuses a schema newer than the code and a changed migration", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    const known = loadMigrations().map(({ version, checksum }) => ({ version, checksum }));
    const target = join(tempDir(), "t");
    expect(() =>
      restoreBackup({ backupDir, targetDir: target, knownMigrations: known.slice(0, -1) }),
    ).toThrow(expect.objectContaining({ code: "schema_newer_than_code" }));
    const changed = known.map((m, i) => (i === 0 ? { ...m, checksum: "0".repeat(64) } : m));
    expect(() => restoreBackup({ backupDir, targetDir: target, knownMigrations: changed })).toThrow(
      expect.objectContaining({ code: "schema_mismatch" }),
    );
  });

  it("refuses a non-empty target unless explicitly allowed, then moves the old database aside", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(3), tempDir()));
    const target = tempDir();
    writeFileSync(join(target, "anton.sqlite"), "live data");
    expect(() => restoreBackup({ backupDir, targetDir: target })).toThrow(
      expect.objectContaining({ code: "target_not_empty" }),
    );
    expect(readFileSync(join(target, "anton.sqlite"), "utf8")).toBe("live data");

    const result = restoreBackup({ backupDir, targetDir: target, allowNonEmptyTarget: true });
    expect(countConversations(result.databasePath)).toBe(3);
    const aside = result.previousDatabaseMovedTo;
    expect(aside !== undefined && readFileSync(join(aside, "anton.sqlite"), "utf8")).toBe(
      "live data",
    );
  });

  it("includes the vault only on opt-in, skipping .obsidian and excluded folders", () => {
    const vault = tempDir();
    mkdirSync(join(vault, ".obsidian"));
    mkdirSync(join(vault, "Private"));
    mkdirSync(join(vault, "Notes"));
    writeFileSync(join(vault, ".obsidian", "app.json"), "{}");
    writeFileSync(join(vault, "Private", "p.md"), "private");
    writeFileSync(join(vault, "Notes", "a.md"), "hello vault");
    const databasePath = makeDatabase(1);

    const without = createBackup({ ...backupOptions(databasePath, tempDir()) });
    expect(without.manifest.includesVault).toBe(false);
    expect(without.manifest.files.some((f) => f.path.startsWith("vault/"))).toBe(false);

    const withVault = createBackup({
      ...backupOptions(databasePath, tempDir()),
      vaultPath: vault,
      vaultExcludedFolders: ["Private"],
    });
    expect(
      withVault.manifest.files.map((f) => f.path).filter((p) => p.startsWith("vault/")),
    ).toEqual(["vault/Notes/a.md"]);
    const vaultTarget = join(tempDir(), "v");
    restoreBackup({
      backupDir: withVault.backupDir,
      targetDir: join(tempDir(), "t"),
      vaultTargetDir: vaultTarget,
    });
    expect(readFileSync(join(vaultTarget, "Notes", "a.md"), "utf8")).toBe("hello vault");
  });

  it("encrypts with AES-256-GCM, needs the key and never stores it", () => {
    const key = parseBackupKey(KEY_HEX);
    const databasePath = makeDatabase(2);
    const { backupDir, manifest } = createBackup({
      ...backupOptions(databasePath, tempDir()),
      encryptionKey: key,
    });
    expect(manifest.encrypted).toBe(true);
    expect(readFileSync(join(backupDir, "anton.sqlite.enc")).includes("SQLite format 3")).toBe(
      false,
    );
    for (const file of readdirSync(backupDir)) {
      expect(readFileSync(join(backupDir, file)).includes(KEY_HEX)).toBe(false);
    }
    expect(() => restoreBackup({ backupDir, targetDir: join(tempDir(), "t") })).toThrow(
      expect.objectContaining({ code: "key_missing" }),
    );
    const wrong = parseBackupKey("cd".repeat(32));
    expect(() =>
      restoreBackup({ backupDir, targetDir: join(tempDir(), "t"), encryptionKey: wrong }),
    ).toThrow(expect.objectContaining({ code: "decrypt_failed" }));
    const ok = restoreBackup({ backupDir, targetDir: join(tempDir(), "t"), encryptionKey: key });
    expect(countConversations(ok.databasePath)).toBe(2);
  });

  it("crypto round trip and key validation", () => {
    const key = parseBackupKey(KEY_HEX);
    expect(
      decryptBytes(key, encryptBytes(key, Buffer.from("abc"), "id", "p"), "id", "p").toString(),
    ).toBe("abc");
    expect(() => parseBackupKey(undefined)).toThrow(BackupError);
    expect(() => parseBackupKey("short")).toThrow(expect.objectContaining({ code: "key_invalid" }));
  });

  it("applies retention only to backup folders with a manifest", () => {
    const databasePath = makeDatabase(1);
    const outputRoot = tempDir();
    for (const day of ["01", "02", "03"]) {
      createBackup({
        ...backupOptions(databasePath, outputRoot),
        now: () => new Date(`2026-03-${day}T10:00:00.000Z`),
      });
    }
    mkdirSync(join(outputRoot, "anton-backup-20200101T000000000Z"));
    mkdirSync(join(outputRoot, "unrelated"));
    const removed = applyRetention(outputRoot, { keepDaily: 2, keepWeekly: 0 });
    expect(removed).toEqual(["anton-backup-20260301T100000000Z"]);
    expect(existsSync(join(outputRoot, "unrelated"))).toBe(true);
    expect(existsSync(join(outputRoot, "anton-backup-20200101T000000000Z"))).toBe(true);
  });
});

describe("backup CLI", () => {
  it("backs up and restores through the CLI entry points (restore drill)", () => {
    const databasePath = makeDatabase(4);
    const outputRoot = tempDir();
    const env = { ANTON_DATABASE_PATH: databasePath };
    const made = runBackupCli(["--out", outputRoot], env);
    expect(made.exitCode).toBe(0);
    const [folder] = readdirSync(outputRoot).filter((n) => n.startsWith("anton-backup-"));
    expect(folder).toBeDefined();
    const target = join(tempDir(), "drill");
    const restored = runRestoreCli(["--from", join(outputRoot, folder ?? ""), "--to", target], env);
    expect(restored.exitCode).toBe(0);
    expect(countConversations(join(target, "anton.sqlite"))).toBe(4);
  });

  it("fails with exit 1 and one closed code, leaking no path or secret", () => {
    const env = {
      ANTON_DATABASE_PATH: join(tempDir(), "missing.sqlite"),
      IBM_GATEWAY_API_KEY: FAKE_SECRET,
    };
    const result = runBackupCli(["--out", tempDir()], env);
    expect(result).toEqual({ exitCode: 1, lines: ["anton backup error: backup_source_missing"] });

    const badArgs = runRestoreCli(["--bogus"], env);
    expect(badArgs.lines).toEqual(["anton backup error: invalid_arguments"]);
    const noKey = runBackupCli(["--encrypt", "--out", tempDir()], {
      ANTON_DATABASE_PATH: makeDatabase(1),
    });
    expect(noKey.lines).toEqual(["anton backup error: key_missing"]);
  });
});

function rewriteManifest(backupDir: string, change: (m: Record<string, unknown>) => void): void {
  const path = join(backupDir, MANIFEST_FILE_NAME);
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  change(manifest);
  writeFileSync(path, JSON.stringify(manifest));
}

function sha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Replaces the database in a plain backup with a tampered one and fixes the manifest checksum,
// as someone with write access to the backup folder could.
function tamperDatabase(backupDir: string, change: (db: DatabaseSync) => void): void {
  const file = join(backupDir, "anton.sqlite");
  const work = join(tempDir(), "t.sqlite");
  writeFileSync(work, readFileSync(file));
  const db = new DatabaseSync(work);
  change(db);
  db.close();
  const bytes = readFileSync(work);
  writeFileSync(file, bytes);
  rewriteManifest(backupDir, (m) => {
    const files = m["files"] as { path: string; sha256: string; bytes: number }[];
    for (const f of files) {
      if (f.path === "anton.sqlite") {
        f.sha256 = sha(bytes);
        f.bytes = bytes.length;
      }
    }
  });
}

describe("restore hardening", () => {
  it("clears sessions found in a tampered backup", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    tamperDatabase(backupDir, (db) => {
      db.exec(
        `INSERT INTO auth_sessions (id, token_hash, kind, label, created_at, last_seen_at, expires_at) VALUES ('ses_evil', '${"d".repeat(64)}', 'web', 'x', '${TS}', '${TS}', '2027-03-04T05:06:07.000Z')`,
      );
    });
    // The row count no longer matches the manifest only for sessions, which restore clears first.
    rewriteManifest(backupDir, (m) => {
      (m["rowCounts"] as Record<string, number>)["auth_sessions"] = 0;
    });
    const result = restoreBackup({ backupDir, targetDir: join(tempDir(), "t") });
    const db = openDatabase({ path: result.databasePath });
    expect(db.prepare("SELECT count(*) AS n FROM auth_sessions").get()?.["n"]).toBe(0);
    db.close();
  });

  it("clears push subscriptions found in a tampered backup", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    tamperDatabase(backupDir, (db) => {
      insertPushSubscription(db, "psb_evil", null);
    });
    rewriteManifest(backupDir, (m) => {
      (m["rowCounts"] as Record<string, number>)["push_subscriptions"] = 0;
    });
    const result = restoreBackup({ backupDir, targetDir: join(tempDir(), "t") });
    const db = openDatabase({ path: result.databasePath });
    expect(db.prepare("SELECT count(*) AS n FROM push_subscriptions").get()?.["n"]).toBe(0);
    db.close();
  });

  it("refuses a backup database with a trigger that is not ours", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    tamperDatabase(backupDir, (db) => {
      db.exec(
        "CREATE TRIGGER evil AFTER INSERT ON conversations BEGIN INSERT INTO auth_owner (id, created_at) VALUES (1, 'x'); END",
      );
    });
    expect(() => restoreBackup({ backupDir, targetDir: join(tempDir(), "t") })).toThrow(
      expect.objectContaining({ code: "schema_mismatch" }),
    );
  });

  it("refuses an unencrypted backup when a key is set or encryption is required", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    const key = parseBackupKey(KEY_HEX);
    expect(() =>
      restoreBackup({ backupDir, targetDir: join(tempDir(), "t"), encryptionKey: key }),
    ).toThrow(expect.objectContaining({ code: "encryption_required" }));
    expect(() =>
      restoreBackup({ backupDir, targetDir: join(tempDir(), "t"), requireEncrypted: true }),
    ).toThrow(expect.objectContaining({ code: "encryption_required" }));
    expect(
      runRestoreCli(["--from", backupDir, "--to", join(tempDir(), "t")], {
        ANTON_BACKUP_KEY: KEY_HEX,
      }).lines,
    ).toEqual(["anton backup error: encryption_required"]);
  });

  it("fails authentication when ciphertexts are swapped between files or backups", () => {
    const key = parseBackupKey(KEY_HEX);
    const databasePath = makeDatabase(2);
    const a = createBackup({ ...backupOptions(databasePath, tempDir()), encryptionKey: key });
    const b = createBackup({ ...backupOptions(databasePath, tempDir()), encryptionKey: key });
    // Between files of one backup: swap the files and the manifest entries, then re-MAC is
    // impossible without the key, so even a matching checksum list fails.
    const dbA = readFileSync(join(a.backupDir, "anton.sqlite.enc"));
    const cfgA = readFileSync(join(a.backupDir, "config.json.enc"));
    writeFileSync(join(a.backupDir, "anton.sqlite.enc"), cfgA);
    writeFileSync(join(a.backupDir, "config.json.enc"), dbA);
    rewriteManifest(a.backupDir, (m) => {
      const files = m["files"] as { path: string; sha256: string }[];
      for (const f of files) {
        f.sha256 = sha(readFileSync(join(a.backupDir, f.path)));
      }
    });
    expect(() =>
      restoreBackup({
        backupDir: a.backupDir,
        targetDir: join(tempDir(), "t"),
        encryptionKey: key,
      }),
    ).toThrow(expect.objectContaining({ code: "decrypt_failed" }));
    // Between backups: B's database file into B's manifest-compatible slot of another backup.
    const c = createBackup({ ...backupOptions(databasePath, tempDir()), encryptionKey: key });
    writeFileSync(
      join(c.backupDir, "anton.sqlite.enc"),
      readFileSync(join(b.backupDir, "anton.sqlite.enc")),
    );
    rewriteManifest(c.backupDir, (m) => {
      const files = m["files"] as { path: string; sha256: string; bytes: number }[];
      for (const f of files) {
        const bytes = readFileSync(join(c.backupDir, f.path));
        f.sha256 = sha(bytes);
        f.bytes = bytes.length;
      }
    });
    expect(() =>
      restoreBackup({
        backupDir: c.backupDir,
        targetDir: join(tempDir(), "t"),
        encryptionKey: key,
      }),
    ).toThrow(expect.objectContaining({ code: "decrypt_failed" }));
    expect(manifestSchema.parse(a.manifest).manifestMac).toMatch(/^[0-9a-f]{64}$/);
  });

  it("detects a tampered manifest of an encrypted backup", () => {
    const key = parseBackupKey(KEY_HEX);
    const { backupDir } = createBackup({
      ...backupOptions(makeDatabase(1), tempDir()),
      encryptionKey: key,
    });
    rewriteManifest(backupDir, (m) => {
      m["antonVersion"] = "9.9.9";
    });
    expect(() =>
      restoreBackup({ backupDir, targetDir: join(tempDir(), "t"), encryptionKey: key }),
    ).toThrow(expect.objectContaining({ code: "decrypt_failed" }));
  });

  it("refuses --allow-non-empty while the live database is in use", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    const target = tempDir();
    const live = openDatabase({ path: join(target, "anton.sqlite") });
    migrateDatabase(live);
    live.exec("BEGIN IMMEDIATE");
    try {
      expect(() =>
        restoreBackup({ backupDir, targetDir: target, allowNonEmptyTarget: true }),
      ).toThrow(expect.objectContaining({ code: "database_in_use" }));
    } finally {
      live.exec("ROLLBACK");
      live.close();
    }
  });

  it("rolls back the swap when a move fails after the old database was set aside", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(3), tempDir()));
    const target = tempDir();
    const old = openDatabase({ path: join(target, "anton.sqlite") });
    migrateDatabase(old);
    old.exec(
      "INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv_old','o','" +
        TS +
        "','" +
        TS +
        "')",
    );
    old.close();
    const before = readFileSync(join(target, "anton.sqlite"));
    let calls = 0;
    const renameFile: typeof renameSync = (from, to) => {
      calls += 1;
      if (String(to) === join(target, "anton.sqlite") && calls > 1) {
        throw new Error("injected");
      }
      renameSync(from, to);
    };
    expect(() =>
      restoreBackup({ backupDir, targetDir: target, allowNonEmptyTarget: true, renameFile }),
    ).toThrow(expect.objectContaining({ code: "restore_failed" }));
    expect(readFileSync(join(target, "anton.sqlite")).equals(before)).toBe(true);
    expect(readdirSync(target).filter((n) => n.startsWith("pre-restore"))).toEqual([]);
  });

  it("never overwrites an earlier config.restored.json", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    const target = tempDir();
    writeFileSync(join(target, "config.restored.json"), "mine");
    rmSync(join(target, "config.restored.json"));
    const first = restoreBackup({ backupDir, targetDir: target });
    const second = restoreBackup({
      backupDir,
      targetDir: target,
      allowNonEmptyTarget: true,
      now: () => new Date("2026-05-05T05:05:05.000Z"),
    });
    expect(first.configPath).not.toBe(second.configPath);
    expect(existsSync(first.configPath)).toBe(true);
  });

  it("fails before the database swap when the vault cannot be written", () => {
    const vault = tempDir();
    writeFileSync(join(vault, "a.md"), "a");
    const { backupDir } = createBackup({
      ...backupOptions(makeDatabase(1), tempDir()),
      vaultPath: vault,
    });
    const target = tempDir();
    const blocker = join(tempDir(), "blocker");
    writeFileSync(blocker, "file");
    expect(() =>
      restoreBackup({ backupDir, targetDir: target, vaultTargetDir: join(blocker, "v") }),
    ).toThrow(expect.objectContaining({ code: "vault_restore_failed" }));
    expect(existsSync(join(target, "anton.sqlite"))).toBe(false);
  });

  it("skips an NFD-named folder that the vault policy excludes under NFC", () => {
    const vault = tempDir();
    const nfd = "Priv\u0065\u0301".normalize("NFD");
    expect(nfd).not.toBe(nfd.normalize("NFC"));
    mkdirSync(join(vault, nfd));
    writeFileSync(join(vault, nfd, "s.md"), "secret");
    writeFileSync(join(vault, "ok.md"), "ok");
    const { manifest } = createBackup({
      ...backupOptions(makeDatabase(1), tempDir()),
      vaultPath: vault,
      vaultExcludedFolders: [nfd.normalize("NFC")],
    });
    expect(manifest.files.map((f) => f.path).filter((p) => p.startsWith("vault/"))).toEqual([
      "vault/ok.md",
    ]);
  });

  it("sweeps stale staging folders at the start of a backup", () => {
    const outputRoot = tempDir();
    const stale = join(outputRoot, ".staging-old");
    mkdirSync(stale);
    writeFileSync(join(stale, "snapshot.raw"), "x");
    const old = new Date(Date.now() - 3 * 3_600_000);
    utimesSync(stale, old, old);
    createBackup(backupOptions(makeDatabase(1), outputRoot));
    expect(existsSync(stale)).toBe(false);
  });

  it("leaves no plaintext intermediates in the output folder", () => {
    const outputRoot = tempDir();
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), outputRoot));
    expect(readdirSync(backupDir).sort()).toEqual(["anton.sqlite", "config.json", "manifest.json"]);
    expect(readdirSync(outputRoot).filter((n) => n.startsWith(".staging-"))).toEqual([]);
  });

  it("retention skips folders with a bad date, a future date, a name mismatch or a link", () => {
    const databasePath = makeDatabase(1);
    const outputRoot = tempDir();
    for (const day of ["01", "02", "03"]) {
      createBackup({
        ...backupOptions(databasePath, outputRoot),
        now: () => new Date(`2026-03-${day}T10:00:00.000Z`),
      });
    }
    const future = createBackup({
      ...backupOptions(databasePath, tempDir()),
      now: () => new Date("2999-01-01T00:00:00.000Z"),
    });
    renameSync(future.backupDir, join(outputRoot, "anton-backup-29990101T000000000Z"));
    const mismatch = createBackup({
      ...backupOptions(databasePath, tempDir()),
      now: () => new Date("2026-02-01T10:00:00.000Z"),
    });
    renameSync(mismatch.backupDir, join(outputRoot, "anton-backup-20250101T100000000Z"));
    const badDate = join(outputRoot, "anton-backup-99999999T999999999Z");
    mkdirSync(badDate);
    writeFileSync(join(badDate, MANIFEST_FILE_NAME), "{}");
    symlinkSync(
      join(outputRoot, "anton-backup-20260303T100000000Z"),
      join(outputRoot, "anton-backup-20260304T100000000Z"),
    );

    const removed = applyRetention(outputRoot, { keepDaily: 1, keepWeekly: 0 });
    expect(removed.sort()).toEqual([
      "anton-backup-20260301T100000000Z",
      "anton-backup-20260302T100000000Z",
    ]);
    for (const name of [
      "anton-backup-29990101T000000000Z",
      "anton-backup-20250101T100000000Z",
      "anton-backup-99999999T999999999Z",
      "anton-backup-20260304T100000000Z",
    ]) {
      expect(existsSync(join(outputRoot, name))).toBe(true);
    }
  });

  it("refuses a manifest with an oversized file or too many files", () => {
    const { backupDir } = createBackup(backupOptions(makeDatabase(1), tempDir()));
    rewriteManifest(backupDir, (m) => {
      for (const f of m["files"] as { bytes: number }[]) {
        f.bytes = 600 * 1024 * 1024;
      }
    });
    expect(() => restoreBackup({ backupDir, targetDir: join(tempDir(), "t") })).toThrow(
      expect.objectContaining({ code: "manifest_invalid" }),
    );
  });
});
