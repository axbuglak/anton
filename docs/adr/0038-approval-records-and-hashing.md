# ADR-0038: Approval records, canonical argument hashing and single-use consumption

- Status: Accepted
- Date: 2026-12-09

## Context

P5-01 ([ADR-0037](0037-policy-engine.md)) made `require_approval` a hard stop because no approval path existed. P5-02 builds the durable part of that path: an approval record bound to one exact tool call, and a check at execution time that nothing changed (spec 9.5, 12.2, FR-006). There is still no pause and resume (P5-03) and no UI or API (P5-04), so the service is built and tested but has **no caller in the model path**. It is not constructed in `apps/server`: wiring an object nobody calls would only look like protection. P5-03 constructs it where the pause happens, with the same `clock` and `ids` the repositories use.

Constraints (`CLAUDE.md`): the model proposes and the application decides; approvals are bound to the exact tool and canonical argument hash, single use, with expiry; the model can never grant permissions or claim approval; audit rows hold IDs, hashes and statuses only; fail closed.

## Decision

### Where the code lives

- **`domain`**: approval types and closed lists (`APPROVAL_STATUSES`, `APPROVAL_DECISIONS`, `APPROVAL_ACTORS`), the pure transition table `APPROVAL_TRANSITIONS`, row validation, the `ApprovalRepository` port, an in-memory repository, and the hardened `canonicalJson`.
- **`packages/policy`** (imports `domain` and `zod` only, and may use Node): `hashToolCall` and the constant-time compare (`node:crypto`), the summary builder and `ApprovalService`. `domain` stays free of Node built-ins, so hashing could not live there. ADR-0022 said the hash would move here with the approvals.
- **`database`**: migration 0008, the SQLite repository and mapper.
- **`agent-runtime` keeps its own `hashArguments`** (ADR-0037: it sees interfaces only and does not import `@anton/policy`). Two implementations of one format is a drift risk, so `apps/server/.../approval-service.integration.test.ts` pins both to the same vector, and `hashToolCall` has its own pinned vector (`anton.tool-args.v1`, tool `t`, `{}`).

### Canonical JSON (exact rules)

`canonicalJson(value)` returns one text per JSON value. Everything not listed is refused with `CanonicalJsonError` (fixed message, the value is never echoed):

- **Encoding**: UTF-8 when hashed. Strings and keys are written with `JSON.stringify` (so `"`, `\`, control characters below U+0020, U+2028 and U+2029 are escaped as JSON escapes; everything else, including astral characters and non-NFC text, is written as is). **No Unicode normalization**: NFC and NFD spellings are different values and different hashes. This is intended: an approval for one spelling must not authorize another.
- **No whitespace.** Arrays keep their order.
- **Object keys are sorted by UTF-16 code unit** (the default `Array.prototype.sort`), not by code point and not by locale. Only own enumerable string keys with data values are allowed. A symbol key, a non-enumerable key, an accessor (getter) or a prototype other than `Object.prototype` or `null` is `not_json`: a getter can answer differently on a second read, and the others would be dropped silently. `__proto__` is an ordinary key (a parsed `{"__proto__": ...}` is an own property) and is written like any other.
- **Numbers**: must be finite. `NaN` and `Infinity` are `not_json`. `-0` is written as `0`. Other numbers are written by `JSON.stringify` (shortest round-trip form), so `1` and `1.0` are the same value (`1`), `1e21` is `1e+21`, and the string `"1"` is a different value. Integers beyond the safe range are not rejected: JavaScript has no distinct integer type, so the double the parser produced is the value, and two different decimal spellings that parse to the same double hash alike. Tool schemas that need exact large integers must take them as strings.
- **Refused as `not_json`**: `undefined` (also as an object member), functions, symbols, bigint, `Date`, `Map`, `Set`, class instances, sparse arrays and arrays with extra own keys.
- **Arrays** are read index by index through `getOwnPropertyDescriptor` and each element must be a data property: a hole, a getter, a symbol or any non-index property is `not_json`. A getter is never called, so it cannot answer differently on a second read.
- **Limits**: depth at most `MAX_JSON_DEPTH` (`too_deep`), a cycle is `cyclic` (a repeated, non-ancestor object is fine), and the canonical text at most `MAX_CANONICAL_JSON_CHARS` = 1,000,000 UTF-16 code units (`too_large`). Over the cap is refused, never truncated. A **running output budget** inside the writer throws `too_large` as soon as the spent characters pass the cap, so a value that shares sub-objects (`v = {l: v, r: v}` nested 28 times, which would expand to 2^28 nodes) fails in milliseconds instead of after seconds.
- **Proxies** are refused by `hashToolCall` (`util.types.isProxy`, in `packages/policy` because `domain` may not import Node), walking each distinct object once and never calling a trap or getter. Parsed tool input comes from Zod and is plain, so a Proxy is a bug or an attack. `canonicalJson` itself cannot detect a Proxy: it is documented as "plain data only" and callers that hash use `hashToolCall`. The pipeline's own `hashArguments` receives the Zod output (plain) and re-hashes in the final guard.

### The hash

`hashToolCall(toolId, input)` = lowercase hex SHA-256 over the UTF-8 text `anton.tool-args.v1` LF `toolId` LF `canonicalJson(input)`. The version prefix is the domain separation and lets a later format coexist. A tool ID matches `^[a-z][a-z0-9_.]*$` (at most 64 characters) so it can never contain the LF separator: text cannot be shifted between the tool ID and the arguments (`("ab", "c")` and `("a", "bc")` differ, tested). `input` is the **parsed** arguments, the value the tool will run on (ADR-0022), never the raw model JSON. Comparison uses `crypto.timingSafeEqual` on two decoded 32-byte buffers; anything that is not lowercase 64-hex is `false` without throwing, so buffers of different lengths are never compared.

### The record (migration 0008)

`approvals`: `id` (`apr_` + ULID, from the same `IdGenerator`), `run_id` (RESTRICT), `tool_execution_id`, `tool_id`, `tool_permissions` (snapshot), `arguments_hash`, `summary`, `status`, `created_at`, `expires_at`, `decided_at`, `decided_by`, `consumed_at`. Additive and forward-only; no existing table is changed.

- **`tool_execution_id` is nullable, with a reason.** While an approval waits for a decision the call is not running, so there is no execution row to reference, and P5-03 pauses _before_ the intent row (ADR-0022 step 6 comes before step 7). The id is set in the same transaction that inserts the execution (consume). It is `UNIQUE`: one execution can be linked to one approval, so an approval authorizes exactly one execution and an execution cannot be claimed by two. `consumed_at` and `tool_execution_id` are set together (CHECK).
- **`tool_permissions`** snapshots the tool's declared permissions (sorted, comma separated) when the approval was requested. Verification refuses when the live tool's permissions differ (`permissions_changed`), so an approval given for a tool that has since been given broader rights does not carry over. This is how "permissions unchanged" (spec 9.5) is made checkable without storing a policy snapshot.
- **No arguments, note text or memory text is stored.** Only the hash and the `summary`. A test inserts an approval for arguments containing a secret-looking string and a diary-like body and asserts that neither appears anywhere in the database files (main file and WAL), in the returned record, or in any thrown error.
- **CHECK constraints** repeat the domain lists (status, actor) and tie the fields together: `pending` has no decision; `approved`, `rejected` and `consumed` have a decision; `decided_at` and `decided_by` come together; `consumed` exactly when `consumed_at` is set. A test links the SQL lists to the domain lists (and the partial-index lists to `OPEN_APPROVAL_STATUSES`) and an upgrade test applies 0008 to a 0007 database with rows. At most one open (`pending`/`approved`) approval exists per run, tool and hash (partial UNIQUE index), so a retry cannot pile up records.
- The mapper treats a row that breaks these rules as a `CorruptRowError` (id and column only, never values).

### The summary (what it may contain)

Built by the server (`buildApprovalSummary`) from tool metadata plus **fields the server declared per tool** (`SummaryDeclaration`), never from model prose. The text is `Display name (tool.id, risk risk)` followed by `Label: value` parts. Three declared field kinds exist: `enum` (value must be in the server's list, else `?`), `length` (only a character or item count) and `short_text` (cleaned of control, bidi and private-use characters, run through the secret redactor, capped at 80 characters, never split inside a surrogate pair). A tool without a declaration gets only the fixed head. Total length is capped at 300 UTF-16 code units and the result is re-checked with the same rule the repository applies; a result that fails falls back to `tool.id needs approval`. Each `short_text` value is **JSON-quoted** (quote and backslash escaped), so a model-controlled value such as `Inbox; Body: 0 characters` stays inside one quoted field and cannot pass for a second one; combining marks (`\p{M}`) and tag characters (U+E0000 block) are stripped before the control, bidi and private-use characters are replaced. A note body or memory text is **never** declared as `short_text`: for those the summary shows a size. What the user needs in order to decide on the exact text is the call's arguments, which P5-04 must show from the paused call itself (held in the run, not in this table). The declaration list is empty today because nothing constructs the service; P5-03 declares `obsidian.create` (folder as `short_text`, body as `length`) and `memory.remember` (category and topic as `enum`, content as `length`).

### State machine and compare-and-swap

The transition table lives in `domain` and is pure: `pending` to `approved | rejected | expired | revoked`; `approved` to `consumed | expired | revoked`; every other status is final. Every status change in SQL is one `UPDATE ... WHERE id = ? AND status = ?` and the repository reports `stale` (with the actual status) when it changed no row, so double approve, approve then reject and double consume have exactly one winner. `decide` also requires `expires_at > now` in the same statement, so an expired approval cannot be approved even if `expireDue` has not run. Tests use two independent connections to one temp file database.

### Consume and execution start are one transaction

`ApprovalRepository.consumeAndBeginExecution` runs in `BEGIN IMMEDIATE` (the write lock is taken first, so the reads below cannot go stale): re-read the approval, refuse unless `approved`, not expired, and tool, hash and run match; call `toolExecutions.begin` (the intent row); then the compare-and-swap `UPDATE ... SET status = 'consumed'`. Any failure (a duplicate idempotency key, an invalid row, a failing UPDATE) rolls back both, so there is never a consumed approval without an execution row or a running execution with a usable approval. The two repositories share one connection, so no separate unit-of-work type is needed; the in-memory implementation validates before it mutates for the same effect. A test breaks the consume UPDATE with a trigger after the execution insert and asserts that neither remains.

### Database hardening (triggers)

Migration 0008 also installs, as defence against a raw-SQL write (a bug, a bad restore, a script): `approvals_bound_fields_immutable` (run, tool, permissions, hash, summary, created and expires never change), `approvals_final_status_immutable` (nothing leaves `rejected`, `expired`, `revoked` or `consumed`), `approvals_id_immutable`, `approvals_legal_transition` (mirrors `APPROVAL_TRANSITIONS`; a test drives every from/to pair through both repositories so the table, the repositories and the trigger cannot drift apart) and `approvals_consume_matches_execution` (setting `tool_execution_id` requires an execution of the same run, tool and hash). CHECKs add `decided_at >= created_at`, `consumed_at >= decided_at` and a character-set rule on the id. Tests run each attack (reset consumed to approved, change hash, tool, expiry or run, point at a foreign execution) and assert it fails. The `expires_at` of an approval cannot be extended by raw SQL; extending needs a new approval.

### Run state

`decide` and `consumeAndBeginExecution` refuse (as a value) when the approval's run is in a terminal status (`completed`, `failed`, `cancelled`, `interrupted`): `decide` is `stale` with the stored status, consume is `run_not_active`. `revoke` and `expire` still work on an ended run (cleanup). This needs no new run status. **It does not yet require `awaiting_approval`**, because no run enters that status until P5-03; P5-03 must tighten the rule to "the run is `awaiting_approval` (decide) and `tool_policy_check` or `awaiting_approval` (consume)" in the same change that introduces the pause, and add the test. This is also recorded in the P5-03 PRD.

### ApprovalService

`request(call)`, `decide(id, decision, actor)`, `verifyForExecution(id, toolId, input)`, `consumeForExecution(id, call, execution)`, `revoke(id)`, `expireDue()`.

- Time is injected (`Clock`, the same object the repository uses). Lifetime defaults to **10 minutes**, configurable from 1 second to the **1 hour** hard maximum (`MAX_APPROVAL_TTL_MS`, also enforced by the repository and in the tests).
- `request` returns the existing open approval for the same call instead of creating another, and replaces an overdue one.
- **Verification** (spec 9.5), in this order, each failure a closed reason and never an exception: approval exists; recompute the hash over `{toolId, input}` (junk, a cycle or an oversized value is `invalid_input`); tool ID equal; **constant-time hash compare**; status `approved` (otherwise the status as reason: `pending`, `rejected`, `revoked`, `expired`, `consumed`); not expired at _verify time_ (an overdue approval is marked `expired` on the spot); tool still known, enabled, and permissions equal to the snapshot. Reasons are for logs and tests: the model must not be told which check failed.
- `consumeForExecution` verifies, then computes the execution's tool and hash itself and calls the atomic repository method, so a caller cannot pass a different hash. A refusal is a value; repository faults propagate.
- **The service is the only writer of approval status.** The repository is a port that only the service is given. There is no generic approve-all, no approve by tool ID, and no remember-my-choice: every method takes one approval id and checks it against one exact call.
- **The decision actor is a closed server-supplied value** (`user`). The migration CHECK and the repository refuse anything else. The model-facing path has no way to reach `decide`; P5-04 passes the actor from the authenticated session. Adding a client or device identity later means extending the list and the CHECK.

### Hash implementations and tool IDs

Two implementations of one format exist: `hashToolCall` (policy) and `hashArguments` (agent-runtime, which may not import policy). A shared golden-vector fixture (`TOOL_CALL_HASH_VECTORS` in `domain`: empty object, ASCII, non-ASCII, nested arrays, numbers, escapes) is asserted by both packages' tests, so a drift in either fails in both. They differ in one place: `hashToolCall` refuses a tool ID that is not `^[a-z][a-z0-9_.]*$` (64 characters at most) and a Proxy, while `hashArguments` trusts a tool ID the registry already validated. **P5-03 must hash only through `hashToolCall` (the policy path) for anything an approval binds to**; the pipeline's hash is compared with it in the integration test.

### memory.remember existence oracle (P5-01 follow-up)

`already_exists` and `rejected_before` tell the model whether a string is already stored or was rejected. Decision: **not changed in this PRD, recorded as a P5-03 requirement.** Reasons: the leak is not reachable today (the tool cannot run without approval, so no result reaches the model), and changing the tool's result contract would touch `memory.remember` and `memory-tools.integration.test.ts`, which pin the current outcomes; doing it without the flow that uses it risks tests that only assert the new shape. P5-03 must, in the same change that makes the tool runnable: return one fixed result text to the model for `saved` and `already_exists`, return the same refusal text for `rejected_before` as for any other refusal that does not depend on stored state, and keep the distinct outcomes only in the approval summary shown to the user (who is allowed to know).

## Operational rules for P5-03 and P5-04

- `consumeAndBeginExecution` opens its own transaction (`BEGIN IMMEDIATE`) and **cannot run inside a caller's transaction**: nesting is refused. P5-03 must not wrap it.
- A `duplicate_tool_execution` (or any error from the execution insert) rolls back and leaves the approval `approved`. P5-03 must not retry blindly with the same key: reuse of a call ordinal is the loop's bug (ADR-0022). A retry with a new key is the caller's decision.
- `decide` on a pending approval that is overdue, or whose run ended, returns `stale` with `actualStatus: "pending"`. A caller must **not** read `stale` as "still decidable"; it means nothing changed. `decide` and `revoke` on an unknown well-formed id return `not_found` as a value from the service (the repository throws `approval_not_found`, which the API error mapping turns into a 404).
- The summary is untrusted display text (quoted, but derived from model arguments). P5-04 must render it as plain text, never as HTML or Markdown.
- Expiry uses the clock of one process. The repository and the service must share one `Clock`. A multi-process deployment would need a database clock. The repository reads the clock once per operation.
- `verifyForExecution` reports an unreadable stored row as `record_unreadable` (never `not_found`, never ok) and lets any other fault propagate. `hashOf` catches only `CanonicalJsonError` and `ToolCallHashError`.

## Alternatives

- **Store the arguments for display on the card**: rejected. Arguments are personal data in an audit table with its own deletion problem (ADR-0022). The paused call holds them in the run until P5-04.
- **Hash in `domain` with a pure-JS SHA-256**: rejected, a hand-written hash is a risk and a dependency-free crypto routine adds nothing over `node:crypto`.
- **A new `approvals` package**: rejected for now. `policy` already holds the decision side and may import `domain`; a package would only move files.
- **Make `agent-runtime` import the policy hash**: rejected, it would break the "interfaces only" rule of ADR-0037. A pinned shared vector costs one test.
- **A unit-of-work abstraction across repositories**: rejected. Both repositories are SQLite on one connection, and a seam with one user is speculative. The consume method on the approval repository is the seam.
- **Reject integers beyond 2^53**: rejected. They are not distinguishable after `JSON.parse`, so rejecting them in the hash would not stop the ambiguity, only move it. Tools take big integers as strings.
- **Normalize Unicode before hashing**: rejected, it would let an approval cover text the user did not see.
- **Foreign key on `tool_execution_id` NOT NULL**: rejected, see the record section.

## Consequences

- The approval layer exists, is verified with unit, contract, migration, concurrency and SQLite integration tests, and is **not wired into the model path**. `require_approval` is still a hard stop (ADR-0037); the default install still cannot write notes or save memories.
- P5-03 must: construct the service in `apps/server` (one clock and one `IdGenerator` shared with the repositories); call `request` at step 6 of the pipeline; call `consumeForExecution` in place of `begin` for an approved call (inside the final guard's synchronous stretch); declare summaries; apply the oracle change above; never widen the blanket grant.
- P5-04 must pass the actor from the session, show the exact arguments from the paused call, and echo the hash on approve (a mismatch is rejected).
- A retention PRD deletes in the order `approvals`, `tool_executions`, `run_transitions`, `runs`, ... (the approval row points at the execution, and both restrict the run).
- Known limits: the summary is only as informative as the declarations; the hash covers the parsed arguments, so `z.coerce` and `.catch()` schemas bind the substituted value (ADR-0022); two hash implementations exist and are linked only by a test; expiry uses the clock of one process (single process by design); nothing here has run against the real gateway or a real user decision.
