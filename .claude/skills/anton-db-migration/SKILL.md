---
name: anton-db-migration
description: Adds or changes SQLite schema, migrations and repositories for Anton safely. Use when creating a table, changing a column, writing a repository, touching FTS5 indexes, or when a PRD says "migration".
---

# Anton database changes

SQLite is the operational store. Obsidian holds knowledge, and the FTS and embedding tables are derived data that must be rebuildable from the vault.

## Migrations

- One numbered SQL file per change in `packages/database/migrations`, for example `0007_approvals.sql`. Never edit a migration that has already run. Add a new one.
- Each migration runs in a transaction and is recorded in `schema_migrations`. A failing migration rolls back and stops startup with a clear message.
- Never recreate, drop or silently reset the user's database. Take a backup before applying pending migrations.
- Make reversible changes where practical and note when one is not.
- Add indexes and foreign keys deliberately. Use `CHECK` constraints for status columns.

## Conventions

- IDs are prefixed ULIDs (`conv_`, `msg_`, `run_`, `appr_`). Timestamps are UTC ISO strings.
- JSON columns hold canonical content. Validate with Zod on read, and a corrupt row gives a typed error.
- Status changes use compare-and-swap (`UPDATE ... WHERE id = ? AND status = ?`) and check the affected row count. This stops double-approve and double-claim races.
- Multi-record state changes use `withTransaction`. Audit rows are written in the same transaction as the change they describe.
- Keep write transactions short. No network or model calls inside one.
- Do not store large binaries in SQLite. Use the filesystem and keep a reference.
- Never store raw secrets. Store sessions and tokens hashed.

## Repositories

- Interfaces live in `domain`, and SQLite implementations in `database`. No SQL outside `packages/database`.
- One mapper per aggregate turns rows into domain objects. API layers never see rows.
- Write repository contract tests once and run them against both the SQLite implementation and an in-memory fake.

## Testing

Use in-memory or temp-file databases only. Test: a fresh DB migrates, a re-run is a no-op, a broken migration leaves the DB unchanged, foreign keys are enforced, and the concurrency rules above. For FTS, test that dropping the index and rebuilding gives identical results.

## WAL and backups

WAL mode, foreign keys on and a busy timeout are set at connection. Back up with the SQLite online backup API or `VACUUM INTO`, never by copying a live WAL database.
