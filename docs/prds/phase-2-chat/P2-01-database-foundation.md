# P2-01 — SQLite foundation and migrations

**Phase:** 2 · **Depends on:** P0-03 · **Size:** M

## Goal
A reliable SQLite layer with versioned migrations, so all later persistence builds on one tested base.

## Scope
- `packages/database`: connection factory, migration runner, transaction helper.
- Binding choice recorded as an ADR after checking Node-version and macOS/Linux compatibility, and whether FTS5 is available (needed in P4-03).
- WAL mode, foreign keys on, busy timeout set.
- Migration `0001`: `conversations`, `messages` (spec §12.2).
- Configurable DB path (`storage/anton.sqlite` default, `ANTON_DATABASE_PATH` override; the spec said `data/`, see ADR-0012).

## Out of scope
Repositories (P2-02). Other tables (created by the PRD that needs them).

## Design
- Migrations are ordered, numbered SQL files with a `schema_migrations` table. Each runs in a transaction.
- Startup applies pending migrations and fails loudly on error. It never recreates or deletes the DB (spec §12.5).
- `withTransaction(fn)` is the only way to do multi-record changes.
- Timestamps are UTC ISO strings. IDs are prefixed ULIDs (`conv_…`, `msg_…`).

## Tasks
- [x] Evaluate bindings; write ADR (ADR-0012).
- [ ] Verify FTS5 support with a throwaway query. Seen working once by hand on the development machine (Node 24.19.0, not a test); on Linux it is deferred to P4-03.
- [x] Connection factory with pragmas; migration runner; transaction helper.
- [x] Migration 0001.
- [x] Tests: fresh DB migrates, re-run is a no-op, a failing migration rolls back and reports clearly, FK enforcement works.

## Acceptance criteria
- [x] Server start creates and migrates the DB.
- [x] A broken migration leaves the DB unchanged.
- [x] Tests run against in-memory or temp-file DBs only.

## Verification
Start the server twice; inspect `schema_migrations`.

Done in a smoke run: the first start created the database and applied migration 1, the second start applied nothing, `schema_migrations` held version 1, and the file mode was 0600.

## Completion notes
Decisions and reasons are in [ADR-0012](../../adr/0012-sqlite-foundation.md). Deviations from this PRD and the spec:
- Binding is the built-in `node:sqlite`, not a third-party package. Engines are now `>=24.15 <25`.
- The default path is `storage/anton.sqlite`, not `data/anton.sqlite`, because `storage/` is the project's gitignored runtime directory. A relative `ANTON_DATABASE_PATH` resolves against the repository root.
- `messages.sequence` with `UNIQUE (conversation_id, sequence)` was added beyond spec §12.2, and `messages.conversation_id` is `ON DELETE RESTRICT`.
- Migrations cannot contain transaction control, `VACUUM`, `ATTACH`, `DETACH` or `PRAGMA` (a scanner rejects them before anything runs). A table rebuild that needs `foreign_keys = OFF` has no mechanism yet.
- Added beyond the PRD: a `VACUUM INTO` backup before pending migrations (same disk, 5 kept after success, cap 20), 0600 file modes, and typed errors with sanitized causes.
- FTS5 verification is not done (see Tasks).

P2-02 inherits: use `withTransaction` for every multi-record change, assign `messages.sequence` inside that transaction as `max(sequence) + 1`, rely on the schema CHECKs, and do not log `DatabaseError.cause` or stack. Later PRDs inherit the P4-03, P10-01, P10-02 and deletion-policy obligations listed in ADR-0012.

Spec refs: §4.3, §12.3–§12.5, NFR-003.
