# ADR-0013: Chat repositories

- Status: Accepted
- Date: 2026-12-02

## Context

P2-02 gives the chat use cases (P2-04) and the HTTP API (P2-05) one persistence interface for conversations and messages, with SQLite behind it (schema from ADR-0012) and an in-memory fake for tests. The PRD names the domain types `Conversation` and `Message`. `domain` already has a `Message`: the provider canonical message (role and content parts, ADR-0005). Stored text is personal data, and error messages get logged. Titles, message JSON and cursors reach the repositories from callers that cross a JavaScript boundary, so the types cannot be trusted at runtime.

## Decision

### Structure

```mermaid
flowchart TD
  subgraph domain["packages/domain (no imports, no Zod)"]
    Ports["Clock, IdGenerator"]
    Types["Conversation, StoredMessage, Page"]
    Ifaces["ConversationRepository, MessageRepository"]
    Errors["RepositoryError, CorruptRowError"]
    Bounds["serializeBounded, normalizeTitle, resolvePageLimit"]
    Fake["createInMemoryChatRepositories"]
  end
  subgraph db["packages/database"]
    Factory["createSqliteChatRepositories"]
    Repos["sqlite conversation and message repositories"]
    Schema["message-content-schema (Zod)"]
    Cursor["cursor (base64url JSON)"]
    Rows["mappers, row-columns, stored-json"]
    Contract["testing/chat-repository-contract"]
  end
  subgraph server["apps/server"]
    Real["createSystemClock, createIdGenerator"]
  end
  Repos --> Ifaces
  Repos --> Bounds
  Rows --> Schema
  Repos --> Cursor
  Fake --> Ifaces
  Contract --> Repos
  Contract --> Fake
  Real --> Ports
```

Repositories receive `ChatRepositoryDeps { clock, ids }`. `domain` defines the ports (`Clock`, `IdGenerator`). The real ones live in `apps/server/src/clock` and `apps/server/src/ids`. They are **not wired** into `main.ts` yet: P2-04 does that.

### Interfaces

- **Synchronous.** `node:sqlite` and `withTransaction` (ADR-0012) are synchronous, so async signatures would promise concurrency the store lacks. Risk: a future remote or async store changes every repository signature and its callers.
- **Naming.** The PRD's "Message" is `StoredMessage { id, conversationId, sequence, message: Message, status, providerMetadata, createdAt }`. `Message` stays the provider canonical message.
- **Ordering and `updatedAt`.** Messages are ordered by `sequence` (1-based, gap-free per conversation, assigned inside the INSERT under `withTransaction`), never by `createdAt` (ADR-0012). `updatedAt` means last message activity: `append` raises it with `MAX(updated_at, now)`, so a clock that moves backwards never lowers it. `rename`, `setArchived` and `transitionStatus` do not change it. `create` sets `updatedAt = createdAt`.
- **Operations.** Conversations: `create`, `get` (includes archived), `list` (non-archived), `rename`, `setArchived(id, archived)`. Messages: `append`, `list`, `listRecent(conversationId, limit)` (the last N, ascending, for building model context), `transitionStatus`. `setArchived(id, false)` restores a conversation (unarchive, added beyond the PRD). `setArchived(id, true)` is idempotent and keeps the original `archivedAt` (`COALESCE`). Unarchiving an active conversation is a no-op.
- **Appending to an archived conversation** is allowed at repository level. Whether a use case may do it is its decision.

### Pagination

- `list` orders by `updatedAt DESC, id DESC` with keyset cursors on `(updatedAt, id)`. A message page orders by `sequence ASC` with a cursor of the last `sequence`.
- A SQLite cursor is opaque base64url JSON, at most 512 characters, validated with a strict Zod schema (ISO UTC timestamp and a `conv_` id of 6 to 128 characters, or a positive integer sequence). Any failure is `invalid_cursor`, and the cursor never reaches SQL or an error message.
- The fake uses its own format (URI-encoded JSON). Cursors are not interchangeable between implementations. The contract suite is given a cursor forger per implementation.
- Accepted: a conversation touched between two page fetches changes its position, so the walk can skip or repeat it. A new conversation does not break an open cursor (tested).
- Limits: default 50, maximum 200, integers only. An out-of-range limit is rejected as `invalid_page_limit`, not clamped, because a silently smaller page looks like the end of the data. `listRecent` uses the same validation.

### Status transitions

`transitionStatus(conversationId, messageId, { expected, next, message?, providerMetadata? })` is a compare-and-swap.

- Allowed: `streaming` to `complete`, `failed` or `cancelled`. Everything else, including the same status, is `invalid_status_transition`, because it is a programming error and not a race.
- A lost race is a **result**, `{ outcome: "stale", actualStatus }`, not an error. Success is `{ outcome: "updated", message }`.
- Scoped by `conversationId`: a message of another conversation and an unknown id are both `message_not_found`, so ids reveal nothing. This also makes "message belongs to the route's conversation" a storage guarantee.
- `providerMetadata`: `undefined` keeps the stored value, `null` clears it. `message`, if given, replaces the content and must keep the stored role.
- Check order, identical in SQLite and the fake: `invalid_status` (`expected`, then `next`), `message_not_found`, `invalid_status_transition`, stale (returned), `role_changed`, then `invalid_message` or `message_too_large` (message, then metadata).
- `append` check order: `invalid_status`, `conversation_not_found`, then `invalid_message` or `message_too_large` (message, then metadata). Input validation of titles and limits happens before the lookup, so `rename` with a bad title reports `invalid_title` even for an unknown id.

### Errors

`RepositoryError` has a code and a fixed message per code, never built from caller or row content. The only caller text allowed in is an id that matches `^[a-z]+_[A-Za-z0-9]{1,64}$`. The code list:

`conversation_not_found`, `message_not_found`, `invalid_cursor`, `invalid_page_limit`, `invalid_title`, `message_too_large`, `invalid_message`, `invalid_status`, `invalid_status_transition`, `role_changed`, `corrupt_row`.

`CorruptRowError` (code `corrupt_row`) carries only `rowId` and `column`. It has no `cause`: the Zod error would quote the stored value. Any row that fails validation on read fails the whole call, so one corrupt row fails the list page it is on (fail fast, on purpose).

### JSON bounds

- Content and provider metadata are stored as JSON text. `serializeBounded(value, kind)` stringifies **once** and returns the text that is stored, so the checked size and depth are the stored size and depth (a `toJSON` that answers differently on a second call cannot bypass the caps).
- Caps: message 1,000,000 characters, metadata 100,000 characters, nesting depth 64 (`MAX_JSON_DEPTH`). The depth is measured by an iterative scan of the text, which ignores brackets inside strings. Length is checked first.
- The same bounds apply **on read** (`isWithinJsonBounds`), before `JSON.parse` and Zod, so a planted large or deep row costs no memory or stack and becomes `corrupt_row`.
- Failure mapping: a `JSON.stringify` failure (cycle, BigInt, throwing `toJSON`, `undefined`) is `invalid_message`, a `RangeError` (stack or string overflow) and an exceeded cap are `message_too_large`. The original error is dropped because it can quote content.

### Validation of content

- `packages/database/src/chat/message-content-schema.ts` duplicates the message schema in Zod, because `database` must not import `model-providers`. It is typed `z.ZodType<Message>`, so a change to the domain type is a compile error. It allows exactly what the type allows: `strictObject` (no unknown properties) and no extra rules such as non-empty ids, media-type prefixes or per-field length limits. A stricter read schema would make a type-valid message unreadable.
- On write, the shape is checked on the parsed copy of the stored text. A shape mismatch is `invalid_message` at the caller, not a `corrupt_row` found on the next read. On read, JSON text and schema failures are `corrupt_row`. The `role` column must equal `content.role`, otherwise `corrupt_row` on `role`.
- `domain` stays Zod-free and import-free, so the in-memory fake validates less than SQLite. Exact limits of the fake: no message shape validation (an extra property or wrong field type is stored); no corrupt-row path (reads cannot fail); cursors are not interchangeable with SQLite's; `__proto__` as an own metadata key is kept by the fake and dropped by SQLite (measured: SQLite returns `{}`, the fake returns the key); non-finite numbers become `null` in both (`JSON.stringify`), not rejected. The fake is exported from the domain barrel (precedent: the fake provider) and is for tests only.

### Titles

`normalizeTitle(raw: unknown)`: non-strings, control characters (U+0000 to U+001F, U+007F), U+2028, U+2029 and lone surrogates are `invalid_title`. The value is trimmed, then must be 1 to 200 UTF-16 units (`String.length`, the one length every runtime computes the same way). `NewConversation.title: undefined` gets the default `"New conversation"`. `null` no longer defaults: it is `invalid_title`.

### Dependencies

`packages/database` now depends on `@anton/domain` and `zod`. `packages/domain` still imports nothing. SQL stays inside `packages/database`: the only other mention of `prepare` outside it is a test in `apps/server` reading `schema_migrations`.

## Alternatives

- **Async interfaces.** Rejected for now: no async store exists, and a promise-returning signature invites calls inside `withTransaction`, which ADR-0012 refuses. Revisit if a remote store appears.
- **Rename domain `Message` or reuse it as the stored type.** Rejected: the provider canonical message is a different concept (no id, no status). `StoredMessage` wraps it.
- **Order by `createdAt` or id.** Rejected in ADR-0012 (same-millisecond ULIDs, clock changes).
- **Offset pagination.** Rejected: it shifts under inserts and costs more on large tables. Keyset is cheap here.
- **Clamp out-of-range limits.** Rejected: see Pagination.
- **Throw on a lost status race.** Rejected: a race is expected under concurrent cancel and finish, so the caller branches on a result instead of catching.
- **Unscoped `transitionStatus(messageId)`.** Rejected: the caller would have to check ownership separately, and a cross-conversation id would leak existence.
- **Import the provider request schema.** Rejected: `database` must not depend on `model-providers`.
- **Zod in `domain` so the fake validates like SQLite.** Rejected: `domain` imports nothing. The cost is the listed fake limits.
- **Share the cursor format via a helper in `domain`.** Rejected: `domain` has no base64 helper (no Node or DOM types), and cursors are private to an implementation.
- **A "mark failed" repository operation.** Not added: `transitionStatus` covers it.

## Consequences

- P2-03 and P2-04 depend on the interfaces only, and tests can use the fake. One contract suite (`packages/database/src/testing/chat-repository-contract.ts`) runs against both implementations.
- The fake and SQLite can still differ on the listed limits. Security-relevant behavior (shape validation, corruption) is tested on SQLite only.
- A 1,000,000 character cap may be too small for large tool results in Phase 3.
- A crash can leave messages in `streaming` forever, because only a live process finalizes them.

### Obligations for later PRDs

- P2-04 and P2-05 must Zod-validate title, limit, cursor, ids and message content at the HTTP boundary, and map `RepositoryError` codes to fixed HTTP responses (404, 400, 409). Log only the code and the safe id, never the stack or the message of an unknown error.
- Verify the message belongs to the route's conversation (already enforced by the scoped `transitionStatus`).
- Decide the policy for appending to an archived conversation. Decided in P2-04: the use case rejects it with `conversation_archived` (ADR-0015).
- Never feed titles or stored text to the model or the logs without untrusted-data framing.
- Do not call the repositories inside another transaction: `withTransaction` refuses nesting. A caller that needs it needs a savepoint-based design first.
- Orphaned `streaming` rows after a crash need a startup recovery step (P2-04 or P3-01). Done in P2-04: `failInterruptedStreaming` runs once at startup (ADR-0015). P3-01 added run-aware reconciliation in front of it and kept it as an orphan sweep ([ADR-0020](0020-durable-run-state-machine-and-startup-reconciliation.md)), which also adds `runs` to `ChatRepositories`.
- The 1,000,000 character cap may be too small for big tool results in P3: truncate them or store them by reference.
- Catch all exceptions in the agent loop, so a repository error cannot leave a message in `streaming`.
- Wire `createSystemClock`, `createIdGenerator` and `createSqliteChatRepositories` in `apps/server` (P2-04). Done in P2-04 (`createChatServices`, ADR-0015).
