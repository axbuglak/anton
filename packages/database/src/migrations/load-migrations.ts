import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseError, safeCause } from "../errors.js";
import { scanMigrationSql } from "./scan-migration-sql.js";
import type { ScanProblem } from "./scan-migration-sql.js";

// This file sits two directories below the package root both as
// src/migrations/ and as dist/migrations/, so one relative path serves both.
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));

const MIGRATION_FILE_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;
const FIRST_VERSION = 1;
// Editors on Windows add a BOM; SQLite would read it as part of the first statement.
const UTF8_BOM = "\uFEFF";
const VERSION_DIGITS = 4;

export type Migration = {
  version: number;
  name: string;
  sql: string;
  /** The SQL without a leading BOM. sha256 hex of it with line endings normalized to LF. */
  checksum: string;
};

type MigrationFile = { version: number; fileName: string };

/**
 * Reads the numbered .sql files of a directory. The directory must contain
 * nothing else (dotfiles such as .DS_Store aside) and the numbers must run
 * 0001, 0002, ... without gaps, so a misnamed or missing file stops startup
 * instead of being skipped. Every file is scanned here, before anything runs.
 */
export function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Migration[] {
  const files = listMigrationFiles(dir);
  if (files.length === 0) {
    throw invalidFiles("Migrations directory contains no migration files");
  }
  files.forEach((file, index) => {
    assertExpectedVersion(file, FIRST_VERSION + index);
  });
  return files.map((file) => readMigration(dir, file));
}

export function formatVersion(version: number): string {
  return String(version).padStart(VERSION_DIGITS, "0");
}

export function checksumOf(sql: string): string {
  // A checkout with CRLF line endings must not look like an edited migration.
  const normalized = sql.replaceAll("\r\n", "\n");
  return createHash("sha256").update(normalized).digest("hex");
}

function listMigrationFiles(dir: string): MigrationFile[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw invalidFiles("Migrations directory cannot be read", error);
  }
  const visibleEntries = entries.filter((entry) => !entry.name.startsWith("."));
  const files = visibleEntries.map((entry) => {
    const match = entry.isFile() ? MIGRATION_FILE_PATTERN.exec(entry.name) : null;
    if (match?.[1] === undefined) {
      throw invalidFiles(`Unexpected entry in migrations directory: ${entry.name}`);
    }
    return { version: Number(match[1]), fileName: entry.name };
  });
  return files.sort((a, b) => a.version - b.version);
}

function assertExpectedVersion(file: MigrationFile, expectedVersion: number): void {
  if (file.version === expectedVersion) {
    return;
  }
  throw invalidFiles(
    `Migration file ${file.fileName} is duplicated or out of sequence (expected version ${formatVersion(expectedVersion)})`,
  );
}

function readMigration(dir: string, file: MigrationFile): Migration {
  let content;
  try {
    content = readFileSync(join(dir, file.fileName), "utf8");
  } catch (error) {
    throw invalidFiles(`Migration file cannot be read: ${file.fileName}`, error);
  }
  const sql = content.startsWith(UTF8_BOM) ? content.slice(UTF8_BOM.length) : content;
  assertExecutable(file, sql);
  const name = file.fileName.slice(VERSION_DIGITS + 1, -".sql".length);
  return { version: file.version, name, sql, checksum: checksumOf(sql) };
}

// The message names the file and the keyword only, never SQL text.
function assertExecutable(file: MigrationFile, sql: string): void {
  const problem = scanMigrationSql(sql);
  if (problem !== undefined) {
    throw invalidFiles(`Migration file ${file.fileName} ${describeProblem(problem)}`);
  }
}

function describeProblem(problem: ScanProblem): string {
  if (problem.kind === "forbidden_statement") {
    return `contains a forbidden ${problem.keyword} statement`;
  }
  return `contains an unterminated ${problem.construct}`;
}

function invalidFiles(message: string, cause?: unknown): DatabaseError {
  return new DatabaseError(
    "invalid_migration_files",
    message,
    cause === undefined ? undefined : { cause: safeCause(cause) },
  );
}
