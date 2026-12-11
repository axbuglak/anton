import type { SqliteDatabase } from "@anton/database";

// Sessions hold only hashes of tokens, but a session that silently works on a restored machine is
// a surprise and a stolen backup would carry live credentials. They are cleared in the copy, so
// the owner pairs again after a restore (ADR-0061). Push subscriptions go too: a row has a NULL
// `session_id` in `localhost-dev`, so the cascade from a cleared session cannot be relied on, and a
// restored machine must not push to devices of the old one. Devices register again after a restore.
const CLEARED_TABLES = ["auth_sessions", "auth_setup_token", "push_subscriptions"] as const;

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export interface SchemaInfo {
  readonly schemaVersion: number;
  readonly migrations: readonly { version: number; checksum: string }[];
}

/** Real tables only: no SQLite internals, no FTS5 virtual tables and their shadow tables. */
export function listCountableTables(db: SqliteDatabase): string[] {
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all();
  const entries = rows.flatMap((row) =>
    typeof row["name"] === "string" ? [{ name: row["name"], sql: String(row["sql"] ?? "") }] : [],
  );
  const virtualNames = entries
    .filter((entry) => /^\s*CREATE\s+VIRTUAL/i.test(entry.sql))
    .map((entry) => entry.name);
  return entries
    .map((entry) => entry.name)
    .filter((name) => !virtualNames.some((v) => name === v || name.startsWith(`${v}_`)))
    .sort();
}

export function countRows(db: SqliteDatabase, tables: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = db.prepare(`SELECT count(*) AS n FROM ${quote(table)}`).get();
    counts[table] = Number(row?.["n"] ?? 0);
  }
  return counts;
}

export function readSchema(db: SqliteDatabase): SchemaInfo {
  const rows = db.prepare("SELECT version, checksum FROM schema_migrations ORDER BY version").all();
  const migrations = rows.flatMap((row) =>
    typeof row["version"] === "number" && typeof row["checksum"] === "string"
      ? [{ version: row["version"], checksum: row["checksum"] }]
      : [],
  );
  const newest = migrations.at(-1);
  return { schemaVersion: newest?.version ?? 0, migrations };
}

export function clearSessionTables(db: SqliteDatabase): void {
  const existing = new Set(listCountableTables(db));
  for (const table of CLEARED_TABLES) {
    if (existing.has(table)) {
      db.exec(`DELETE FROM ${quote(table)}`);
    }
  }
}

export function integrityCheckPasses(db: SqliteDatabase): boolean {
  const rows = db.prepare("PRAGMA integrity_check").all();
  return rows.length === 1 && rows[0]?.["integrity_check"] === "ok";
}

/**
 * Every schema object (tables, indexes, triggers, views) with its SQL, sorted. Two databases with
 * the same fingerprint have the same schema, so a trigger or view that is not ours shows up.
 */
export function schemaFingerprint(db: SqliteDatabase): string {
  const rows = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'",
    )
    .all();
  return rows
    .map((row) => [row["type"], row["name"], row["tbl_name"], row["sql"]].map(String).join("|"))
    .sort()
    .join("\n");
}
