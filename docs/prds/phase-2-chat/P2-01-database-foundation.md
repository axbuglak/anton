# P2-01 — SQLite foundation and migrations

**Phase:** 2 · **Depends on:** P0-03 · **Size:** M

## Goal
A reliable SQLite layer with versioned migrations, so all later persistence builds on one tested base.

## Scope
- `packages/database`: connection factory, migration runner, transaction helper.
- Binding choice recorded as an ADR after checking Node-version and macOS/Linux compatibility, and whether FTS5 is available (needed in P4-03).
- WAL mode, foreign keys on, busy timeout set.
- Migration `0001`: `conversations`, `messages` (spec §12.2).
- Configurable DB path (`data/anton.sqlite` default).

## Out of scope
Repositories (P2-02). Other tables (created by the PRD that needs them).

## Design
- Migrations are ordered, numbered SQL files with a `schema_migrations` table. Each runs in a transaction.
- Startup applies pending migrations and fails loudly on error. It never recreates or deletes the DB (spec §12.5).
- `withTransaction(fn)` is the only way to do multi-record changes.
- Timestamps are UTC ISO strings. IDs are prefixed ULIDs (`conv_…`, `msg_…`).

## Tasks
- [ ] Evaluate bindings; write ADR; verify FTS5 support with a throwaway query.
- [ ] Connection factory with pragmas; migration runner; transaction helper.
- [ ] Migration 0001.
- [ ] Tests: fresh DB migrates, re-run is a no-op, a failing migration rolls back and reports clearly, FK enforcement works.

## Acceptance criteria
- Server start creates and migrates the DB.
- A broken migration leaves the DB unchanged.
- Tests run against in-memory or temp-file DBs only.

## Verification
Start the server twice; inspect `schema_migrations`.

Spec refs: §4.3, §12.3–§12.5, NFR-003.
