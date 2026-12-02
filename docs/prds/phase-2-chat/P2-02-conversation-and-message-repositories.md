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
- [x] Define domain types and repository interfaces.
- [x] SQLite implementations and mappers.
- [x] Contract tests run against both the SQLite implementation and an in-memory fake.
- [x] Tests: ordering, pagination, archive hides from list, corrupt JSON gives a typed error (the corrupt-row tests run on SQLite only, the in-memory fake has no corrupt-row path).

## Acceptance criteria
- [x] All repository operations are covered by tests.
- [x] No SQL outside `packages/database`. A grep over `apps/`, `packages/` and `integrations/` finds SQL access only in `packages/database` and in one P2-01 test (`apps/server/src/database/start-database.test.ts`, reads `schema_migrations`).
- [x] Message order is stable. It is by `sequence`, not by creation time (see Completion notes).

## Verification
Unit and integration tests; inspect the DB with the `sqlite3` CLI after a test run.

- [x] Ran the SQLite repositories on a temporary file database (created under the OS temp directory by a throwaway script, deleted afterwards) with two conversations, one archived, and a streaming message finalized to `complete`. `sqlite3` (3.54.0) showed sequences 1, 2 and 1 per conversation, roles and statuses as written, the archived conversation with `archived_at` set, and `pragma integrity_check` returned `ok`.

Spec refs: FR-001, §12.2, §12.3, §3.4.

## Completion notes

Decision record: [ADR-0013](../../adr/0013-chat-repositories.md). OKF concept: `decisions/chat-repositories`.

Deviations from the PRD text:
- The stored message type is `StoredMessage { message: Message }`. The domain `Message` already is the provider canonical message, so the PRD's "Message" means `StoredMessage`.
- Messages are ordered by `sequence` (assigned inside the INSERT under `withTransaction`), not by creation time, as ADR-0012 decided.
- `transitionStatus` takes the conversation id and returns a `stale` result for a lost race instead of throwing. A message of another conversation is `message_not_found`. Only `streaming` can move, to `complete`, `failed` or `cancelled`.
- The repository interfaces are synchronous, matching `node:sqlite` and `withTransaction`.
- Added beyond the PRD: unarchive (`setArchived(id, boolean)`), `listRecent` (last N messages for model context), size and depth caps on stored JSON (1,000,000 and 100,000 characters, depth 64, enforced on write and read), and a title rule set (control characters and lone surrogates rejected, `null` no longer defaults).
- The in-memory fake (exported from the domain barrel) validates less than SQLite because `domain` has no Zod. Its limits are listed in the ADR.

What later PRDs inherit:
- P2-03 has no dependency on the repositories. P2-04 wires `createSystemClock`, `createIdGenerator` and `createSqliteChatRepositories` in `apps/server` (none of them is wired yet), decides the policy for appending to an archived conversation, and adds recovery for messages left in `streaming` after a crash.
- P2-04 and P2-05 validate title, limit, cursor, ids and message content with Zod at the HTTP boundary, map `RepositoryError` codes to fixed HTTP responses, and log only the code and a safe id.
- The full obligation list is in ADR-0013.
