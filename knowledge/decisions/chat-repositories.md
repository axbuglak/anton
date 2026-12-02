---
type: Decision
title: Chat repositories contract (P2-02)
description: "Synchronous conversation and message repositories with StoredMessage, sequence ordering, keyset cursors, compare-and-swap status transitions scoped by conversation, bounded JSON on write and read, and typed errors with fixed messages."
tags: [repositories, conversations, messages, sqlite, p2-02, pagination, security, errors]
generated: { by: agent/mcp, at: "2026-12-02T04:43:33Z" }
status: stable
---

Full record: docs/adr/0013-chat-repositories.md. Code: packages/domain/src (interfaces, errors, bounds, in-memory fake), packages/database/src/chat (SQLite), contract suite in packages/database/src/testing/chat-repository-contract.ts, real Clock and IdGenerator in apps/server/src/clock and ids (not wired until P2-04).

## Decisions
- Interfaces are synchronous (node:sqlite and withTransaction are). A future remote store would change them.
- `StoredMessage { message: Message }`: domain `Message` is the provider canonical message, the PRD's "Message" means StoredMessage.
- Messages order by `sequence`, never createdAt. `updatedAt` is last message activity: append bumps it with MAX (monotonic), rename, setArchived and transitionStatus do not.
- List order is updatedAt DESC, id DESC with keyset cursors (opaque base64url JSON, strict Zod validation, invalid_cursor). The fake uses its own cursor format. A conversation touched between page fetches can be skipped or repeated (accepted). Message cursor is the sequence.
- Limits: default 50, max 200, out of range rejected (invalid_page_limit), not clamped.
- `setArchived(id, boolean)` supports unarchive and is idempotent (keeps the first archivedAt). Appending to an archived conversation is allowed at repository level, the use case decides.
- `transitionStatus(conversationId, messageId, change)` is a compare-and-swap: only streaming to complete, failed or cancelled. A lost race returns `{ outcome: "stale", actualStatus }`. Scoped by conversation: another conversation's id is message_not_found (no existence oracle). Order: invalid_status, message_not_found, invalid_status_transition, stale, role_changed, invalid_message or message_too_large.
- Errors: RepositoryError with fixed messages and codes conversation_not_found, message_not_found, invalid_cursor, invalid_page_limit, invalid_title, message_too_large, invalid_message, invalid_status, invalid_status_transition, role_changed, corrupt_row. CorruptRowError carries only rowId and column, no cause.
- JSON bounds: message 1,000,000 chars, metadata 100,000, depth 64, applied on write and on read (before parse). serializeBounded stringifies once. Stringify failure is invalid_message, RangeError or exceeded cap is message_too_large.
- Zod message schema is duplicated in packages/database, typed `z.ZodType<Message>` so domain drift is a compile error, strict objects and no extra rules. domain stays Zod-free, so the in-memory fake validates less: no shape validation, no corrupt-row path, cursors not interchangeable, `__proto__` key kept by the fake and dropped by SQLite.
- Titles: non-string, control characters, U+2028/2029 and lone surrogates rejected, 1 to 200 UTF-16 units after trim, null no longer defaults.

## Obligations for later PRDs
- P2-04 and P2-05 must Zod-validate title, limit, cursor, ids and message content at the HTTP boundary, and map RepositoryError codes to fixed HTTP responses (404, 400, 409). Log only the code and safe id, never stack or an unknown error's message.
- Verify the message belongs to the route's conversation (enforced by scoped transitionStatus).
- Decide the archived-conversation append policy.
- Never feed titles or stored text to the model or logs without untrusted-data framing.
- Repositories must not be called inside another transaction (withTransaction refuses nesting).
- Orphaned `streaming` rows after a crash need a startup recovery step in P2-04 or P3-01.
- The 1,000,000 char cap may be too small for big tool results in P3: truncate or store by reference.
- Catch all exceptions in the agent loop.
- Wire createSystemClock, createIdGenerator and createSqliteChatRepositories in apps/server (P2-04).

# Related Concepts
- [SQLite foundation on node:sqlite (P2-01)](sqlite-foundation.md): Builds on the schema, sequence column and withTransaction from ADR-0012.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P2-02 is done; later PRDs inherit the obligations listed here.
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): domain defines interfaces and ports, packages/database implements them and now depends on domain and zod.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): Stored titles and message text are untrusted data and need framing before reaching the model or logs.
- [Testing strategy](../requirements/testing-strategy.md): One contract suite runs against the SQLite and in-memory implementations.
