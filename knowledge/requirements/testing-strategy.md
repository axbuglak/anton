---
type: Requirement
title: Testing strategy
description: "Unit, integration, contract, security, reliability and one end-to-end workflow; external services are mocked in CI."
tags: [testing, quality]
generated: { by: agent/mcp, at: "2026-12-02T03:03:20Z" }
status: stable
---

- Unit: state transitions, tool selection, permission evaluation, approval hashing, context assembly, retry decisions, provider normalization.
- Integration: SQLite repositories and migrations, FTS, vault adapter, HTTP and SSE sequences, job recovery, registry. Use temp databases and generated vaults, never real ones.
- Contract: one provider conformance suite and one tool contract helper.
- Security: path traversal, invalid schema, disabled tool, missing permission, changed or expired approval, prompt injection in notes and web results, malicious MCP, secret redaction, unauthorized request, duplicate job delivery. Name each test after the attack.
- Reliability: restart mid-run, restart with queued job, provider timeout, MCP down, database busy, malformed stream, tool timeout, no duplicate side effect on retry.
- End to end: open app, create conversation, send, stream, reopen, safe tool, high-risk tool approval, approve or reject, check audit.
- Performance: measure startup, RAM, query latency, indexing throughput and first-token latency on the Mac and each candidate host.
- Real gateway tests are opt-in and never need secrets in CI. Since P1-07: `*.live.test.ts` files are excluded from the default `pnpm test`, run only with `ANTON_LIVE_TESTS=1 pnpm test:live` from the owner's own shell, under a budget of 20 requests and 200 output tokens each, with property assertions and failure messages that carry no model output. A default-CI dry run against the fake provider keeps the live assertions honest. See `decisions/provider-smoke-cli-and-live-tests` and `docs/live-checks.md`. Not run against the real gateway yet.

# Related Concepts
- [Security invariants](security-invariants.md): security tests prove the invariants
- [Provider smoke CLI and opt-in live tests (P1-07)](../decisions/provider-smoke-cli-and-live-tests.md): how the opt-in live tests are gated, budgeted and kept secret-free
