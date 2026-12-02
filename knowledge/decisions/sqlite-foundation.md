---
type: Decision
title: "SQLite foundation on node:sqlite (P2-01)"
description: "The database layer uses the built-in node:sqlite (Node >=24.15), forward-only checksummed SQL migrations with a pre-migration VACUUM INTO backup, a synchronous BEGIN IMMEDIATE withTransaction, and typed errors that never expose raw SQLite causes."
tags: [sqlite, database, migrations, backup, p2-01, transactions, security]
generated: { by: agent/mcp, at: "2026-12-02T04:43:34Z" }
status: stable
---

Full record: docs/adr/0012-sqlite-foundation.md. Code: packages/database, wired in apps/server/src/database and main.ts.

## Decisions
- Binding is the built-in `node:sqlite` (`DatabaseSync`), engines `>=24.15 <25`. better-sqlite3 was rejected (native addon, build scripts on macOS and Linux/ARM). No dependency added. `SqliteDatabase` is a thin interface, so a swap stays inside packages/database.
- Pragmas: WAL, synchronous NORMAL, foreign_keys, busy_timeout 5000 ms, each read back (`database_pragma_failed`). `enableDefensive` on. `trusted_schema` NOT turned off yet.
- Path: default `storage/anton.sqlite` (not the spec's data/), `ANTON_DATABASE_PATH` override, blank means default, relative paths resolve against the repo root. The open path must be absolute or exactly `:memory:` (no `file:`, `?`, `#`, NUL, trailing separator). Files 0600, directories this package creates 0700.
- Migrations: numbered forward-only SQL in `packages/database/migrations/`, `schema_migrations(version,name,checksum,applied_at)`, checksum of BOM-stripped LF-normalized text. Checksum mismatch, out-of-order and database-ahead fail startup before any write. Each migration runs in `withTransaction` with its schema_migrations row. A scanner rejects transaction control, VACUUM, ATTACH/DETACH and PRAGMA before execution, so a table rebuild needing `foreign_keys=OFF` has no mechanism yet. Migration 0001 is frozen.
- Backups: `VACUUM INTO` before pending migrations on a populated file DB, in `storage/backups/`, named `anton-<utc>-before-NNNN[-k].sqlite`. Keep 5 after success, hard cap 20 at creation, prune only after success, never delete the current backup. Same-disk only, not periodic or off-disk.
- Errors: typed `DatabaseError` codes, causes reduced to `{name, code}` by `safeCause`. Never log `error.cause` or the stack of a DatabaseError.
- `withTransaction`: BEGIN IMMEDIATE, synchronous only (a returned promise is rolled back and rejected with `transaction_misuse`), no nesting.
- Schema 0001: conversations and messages with prefixed-ULID GLOB checks, UTC ISO strftime checks, status set streaming/complete/failed/cancelled, `messages.sequence` with UNIQUE(conversation_id, sequence) added beyond spec 12.2, messages FK ON DELETE RESTRICT.

## Obligations for later PRDs
- DONE (P2-02, ADR-0013): repositories use `withTransaction`, assign `sequence` inside the INSERT and rely on the CHECKs.
- P4-03 must verify FTS5 on macOS and Linux (not proven by P2-01 tests) and revisit `trusted_schema`.
- P10-01 Docker image must ship `packages/database/migrations/`, run non-root with a writable storage volume.
- P10-02 owns real backup and restore (periodic, off-disk, restore procedure).
- The retention and deletion PRD must purge old backups when conversations are deleted, because backups hold conversation text.
- A single writer process is assumed.

# Related Concepts
- [SQLite for operations, Obsidian for knowledge](sqlite-and-obsidian-storage.md): Implements the SQLite side of the storage split: WAL, migrations, backup before migrating.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P2-01 is done; later PRDs inherit the obligations listed here.
- [Config loading and log redaction](config-and-logging.md): Adds ANTON_DATABASE_PATH to the config and logs only file base names.
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): packages/database imports no workspace package; apps/server wires it.
- [Chat repositories contract (P2-02)](chat-repositories.md): P2-02 repositories build on this schema and fulfil its repository obligation.
