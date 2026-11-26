# P6-03 — MCP trust and failure isolation

**Phase:** 6 · **Depends on:** P6-02 · **Size:** M

## Goal
Treat MCP servers as untrusted. Their output is data, their descriptions can lie, and their failures stay contained.

## Scope
- Tool results from MCP are framed as `external tool output` (untrusted data) and size-capped.
- Tool descriptions are sanitized and length-capped. Suspicious patterns (instruction-like text) are flagged in the UI and logs.
- Server identity: pin the command or URL and the tool list hash. A change (new tools, changed descriptions) disables the new tools until the user reviews them.
- Isolation: per-call timeouts, a concurrency limit per server, a circuit breaker after repeated failures, and no shared state between servers.
- Server crash or malformed output gives a normal tool error to the model, and the run continues.

## Out of scope
OS-level sandboxing of servers (note as a future option if untrusted servers are ever wanted).

## Design
- **Circuit breaker** (a small state machine, closed, open, half-open) lives in the manager, so the pipeline needs no knowledge of it.
- Pinning data is stored in SQLite (`integration_accounts` metadata), and never in the model's context.

## Tasks
- [ ] Output framing and description sanitizing.
- [ ] Tool-list pinning and review state.
- [ ] Circuit breaker with tests.
- [ ] Security tests (spec §18.2): a malicious tool description, malicious tool output that tries to trigger another tool, an oversized output, a server that hangs, a server that changes its tools after approval.

## Acceptance criteria (phase 6 gate)
- MCP tools appear through the normal registry, and their output is treated as untrusted.
- A server can be disabled.
- A failing MCP server does not crash the core.
- The malicious-server tests pass.

## Verification
Run the security tests, then kill the fixture server mid-call and watch the chat recover.

Spec refs: §8.5, §9.6, §18.2, §18.3, §15 Phase 6.
