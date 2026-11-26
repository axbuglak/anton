# P2-02 — Conversation and message repositories

**Phase:** 2 · **Depends on:** P2-01 · **Size:** M

## Goal
Domain-level repositories for conversations and messages, hiding SQL row shapes from the rest of the app.

## Scope
- Domain types in `packages/domain`: `Conversation`, `Message` (role, content parts, status, timestamps).
- Repository interfaces in `domain`; SQLite implementations in `packages/database`.
- Operations: create, list (non-archived, newest first, paginated), get, rename, archive, append message, list messages (paginated), update message status.
- Messages store canonical content parts as JSON. Tool call/result roles are supported in the schema now (used from P3).

## Out of scope
Search across conversations (later). Run records (P3-01).

## Design
- **Repository pattern:** the application layer depends on interfaces, so tests can use in-memory fakes.
- Row to domain mapping lives in one mapper per aggregate. API layers never see rows.
- Content JSON is validated with Zod when read.

## Tasks
- [ ] Define domain types and repository interfaces.
- [ ] SQLite implementations and mappers.
- [ ] Contract tests run against both the SQLite implementation and an in-memory fake.
- [ ] Tests: ordering, pagination, archive hides from list, corrupt JSON gives a typed error.

## Acceptance criteria
- All repository operations are covered by tests.
- No SQL outside `packages/database`.
- Message order is stable and by creation time with a tiebreak.

## Verification
Unit and integration tests; inspect the DB with the `sqlite3` CLI after a test run.

Spec refs: FR-001, §12.2, §12.3, §3.4.
