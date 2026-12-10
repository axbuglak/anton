# ADR-0046: MCP trust, pinning and failure isolation

- Status: Accepted
- Date: 2026-12-11

## Context

P6-01 and P6-02 (ADR-0044, ADR-0045) connect MCP servers and register their tools through the one pipeline, with sanitized text, local risk, an output cap, timeouts and approval revocation on redefinition. What was missing: a server can still change what it offers after the user looked at it, a description can carry instructions, and one failing server could keep being called. The user configures each server, but the server is still third-party code and may be updated or compromised later.

## Decision

- **Output framing (verified, not changed).** An MCP result is `{ text, isError, truncated }` and goes through the same `frameToolResult` as every tool: labelled `untrusted="true"`, escaped (`<`, `>`, `&`, controls and hidden characters become `\uXXXX`, so server text cannot close or reopen a frame), capped per result by the pipeline and by the run budget, and first capped by `maxOutputChars` at the adapter. Security tests plant a fake closing frame and an instruction to call another tool.
- **Suspicious text (tripwire).** `detectSuspicious` (integrations/mcp) checks the raw description and every schema string (descriptions, titles, enum and const members, property names) against a small fixed list of regular expressions on text that is first stripped of hidden characters, NFKC-normalized and lower-cased. Closed codes: `override_instructions`, `role_or_prompt_claim`, `conceal_from_user`, `tool_chaining`, `data_exfiltration`, `markup_injection`, `hidden_characters`, `oversized_text` (description over 1,500 characters). It is deterministic and not a classifier: it will miss paraphrases, and nothing relies on it for safety (risk is local, calls need policy and approval). A flagged tool is stored `needs_review`, is NOT offered until the user reviews it, and is logged by tool id and codes (`mcp_suspicious_tool`), never the text.
- **Pinning.** Per server, SQLite (migration 0016, tables `mcp_server_pins` and `mcp_tool_pins`) stores: a hash of the identity (transport, command, args, cwd and the NAMES of env variables, or URL and header names; never an env value or secret), the tool-list hash (sorted name and definition hash) and per tool the definition hash (name, cleaned description up to 2,000 characters, cleaned schema), a status (`approved`, `needs_review`, `rejected`) and the suspicious codes. Descriptions and schemas are never stored. The port `McpPinStore` is in `domain` with an in-memory and a SQLite implementation sharing one contract test.
- **Policy (`evaluatePin`, pure).**
  - First sight of a server: every tool is `needs_review`. The safest default needs an explicit review. A new server config key `autoPin: true` is the user's explicit decision to approve unflagged tools on FIRST SIGHT only. `trust` stays informational.
  - Changed identity (command, args, URL, env or header names): every tool goes back to `needs_review`, `autoPin` or not, since it may be a different program.
  - Same identity: an unchanged tool keeps its status; a new or changed tool becomes `needs_review`; a rejected tool that changes gets another review; a removed tool just disappears. Statuses persist across restarts.
  - A tool the user approved keeps that decision when a newer detector later flags the same unchanged definition: the user saw that exact definition.
  - An empty discovery (disconnect) never rewrites the pin, so a reconnect does not turn everything into "new".
- **Offering.** The provider asks the pin service which raw names are approved and registers only those. Tools that fall out (changed, new, flagged) are unregistered through the existing path, which revokes their open approvals (ADR-0045). If the pin store throws, nothing of that server is offered (fail closed).
- **Review API.** `McpPinService.approvePin(serverId)` approves every tool waiting for review (flagged ones included, since the user decided), `rejectPin(serverId)` rejects them, `review(serverId)` returns names, statuses and codes only. A decision re-syncs the provider. Both return the number of tools changed. The HTTP routes and UI are P6-04. `wireMcp` now returns `{ manager, pins }`.
- **Isolation.** Per server in the manager, no shared state: a limit of concurrent calls (`maxConcurrentCalls`, default 4, max 32) that refuses the excess at once with `server_busy` (a bounded queue would let a wedged server hold runs), and a circuit breaker (`createCircuitBreaker`, pure, injected clock) with `breakerFailureThreshold` (default 3 consecutive failures) and `breakerOpenMs` (default 30 s). Closed, open, half-open: open fails fast with `circuit_open` and never calls the server; after the window exactly one probe is allowed; a successful probe closes, a failed one reopens. A tool-level `isError` answer counts as success (the server worked). Timeouts, broken connections and malformed answers count as failures. A refused-busy call does not consume the probe. `health()` now shows `circuit` and `inFlightCalls`.
- **Audit.** No new audit event kind: pin decisions are logged by ids and counts, and `approval.revoked` already covers revocation. When P6-04 adds the HTTP decision it should add a `settings.changed`-style event through the strict schema at that point.
- **Not in scope.** OS-level sandboxing of servers (a future option if untrusted servers are ever wanted).

## Alternatives

- Auto-approving first sight by default: rejected, the server's own say-so would be the approval.
- A classifier or model to judge descriptions: rejected, non-deterministic and itself injectable.
- Queueing calls above the limit: rejected, it hides a wedged server behind latency.
- Storing descriptions in the pin for a diff view: rejected for now, it is untrusted text in the database; P6-04 can show the live definition as plain text.
- Putting pin data in `integration_accounts` (the PRD design note): that table does not exist yet, so two small dedicated tables are used.

## Consequences

- Default install: a configured MCP server connects but offers no tool until the user approves it (service API now, UI in P6-04). Users who want the old behavior set `autoPin: true` per server.
- A server that changes any definition loses exactly the changed tools until reviewed, and their open approvals are revoked.
- The detector will have false positives (a legitimate "do not tell the user" in a description) and false negatives. A false positive costs one review.
- Pin rows are an operational record; migration 0016 is forward-only and additive.
- HTTP transport is still unverified.

## Review hardening (after review)

- **Decisions are bound to what was reviewed.** `review()` returns the server `toolListHash` and each tool's `definitionHash`. `approvePin` and `rejectPin` take `{ toolListHash, tools? }` and refuse with the closed code `stale_review` when the stored pin differs, or when a named tool's hash does not match; nothing changes. The write itself is a compare-and-swap in the store (`save(pin, { expectedToolListHash })` returns `"stale"` inside the transaction), so a discovery that lands between the read and the write wins.
- **Per tool, flagged tools by name.** With `tools` given, only those tools change. Without it (bulk), only waiting tools that are NOT flagged change: a flagged tool needs an explicit entry naming it.
- **Withdrawal.** `revokePin(serverId, toolName)` demotes an approved or waiting tool to `rejected` (no hash needed: it only removes trust). The provider unregisters it and revokes its open approvals through the ADR-0045 path. Unknown tool: `unknown_tool`.
- **Breaker clock and epochs.** The manager's default clock is monotonic (`performance.now()`); `now` stays injectable. A backwards step re-anchors the open window, so it can delay the probe by one window at most. Each admitted call carries an epoch ticket; a result from an earlier epoch is ignored, so a stale success cannot close a half-open circuit.
- **Startup pruning.** `pruneUnconfigured()` runs at wire time and removes pins of server ids no longer in the config (counts only logged).
- **Store.** Tools are returned sorted by name in both stores; only SQLite constraint errors become `invalid_mcp_pin`, anything else (busy, closed handle) is rethrown unchanged.

## Known limits (explicit)

- JSON-RPC protocol errors and malformed answers count as breaker failures. A result with `isError: true` counts as success (the server answered). Accepted: a server that always answers `isError` never opens the circuit.
- A deleted pin row, or a restored old database, is first sight again. With `autoPin: true` that re-approves unflagged tools. Say so plainly: `autoPin` trusts the server at first sight each time the pin is missing. Not mitigated; keep `autoPin` off for servers you do not fully control.
- The identity hash covers the command, arguments, cwd and env names (or URL and header names), not the package contents behind them. `npx pkg@latest` can change without the hash changing: pin versions in the config (`pkg@1.2.3`).
