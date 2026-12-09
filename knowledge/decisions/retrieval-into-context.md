---
type: Decision
title: Retrieval into the agent context (P4-08)
description: "Deterministic keyword Retriever over note and confirmed-memory indexes, rendered as a separate fixed-text escaped untrusted-data message before the user message, user-rows-only query, no influence on tool selection, per-conversation and global switches, sources recorded on the run as ids and hashes."
tags: [memory, retrieval, security, context, p4-08]
generated: { by: agent/mcp, at: "2026-12-09T15:00:00Z" }
status: stable
---

Recorded in docs/adr/0035-retrieval-into-context.md (ADR-0035). Verified with the fake provider, a generated vault and temp SQLite only. Never run with the real gateway or a real vault (pending user items in docs/live-checks.md).

## Decision
- Stored note and memory text now reaches the model without a tool call, so the framing is the main deliverable. The block is a message of its own right before the current user message (never a part of the user's message: the gateway adapter joins parts into one string; never in the system message). The role is `user` because the contract has no lower one; fixed server text says the user did not write it and it is untrusted data to cite by `ref`.
- Items use the same escape helper and frame as tool results. Path or memory id, title, heading, trust label (`user-authored note` or `stored memory`), time and excerpt all sit inside the escaped JSON payload. "Nothing found" is stated in fixed text, and sources that may conflict get one fixed sentence (deterministic rule).
- The query comes from user rows only (latest message plus two earlier). Assistant text, tool results and earlier retrieval blocks never feed it. Retrieved text cannot reach tool selection, the system prompt or tool descriptions. Secrets in notes are masked by the existing single redaction choke point.
- `Retriever` is a domain interface, the keyword implementation lives in `packages/memory` and is wired in `apps/server`. Notes first, memories get one third of K, scores of the two indexes are never compared. Budget share default 15 percent (ceiling 25).
- `ANTON_RETRIEVAL_ENABLED` (unset: on when a vault is open or a confirmed memory exists) and the per-conversation `retrievalEnabled` (API only, never the model); off means no query is issued. Sources injected into a run are stored as ids and hashes in `run_sources` and returned by `GET /api/v1/runs/:id`.
- Review round: notes under Anton/ and non-direct memories get lower-trust labels, the vault policy is re-checked at query time, failed notes are not injected, retrieval budget is capped by what is left after the guaranteed parts, tokenizer folding matches the index exactly (Latin marks only), terms capped at 8 with stop words.
- Eval `pnpm retrieval:eval`: 18 synthetic questions, hit@1/3/5 = 16 of 18, misses are inflected forms. Synthetic and small.

# Related Concepts
- [Context builder (P3-05)](context-builder.md)
- [Memory records, provenance and the review queue (P4-07)](memory-records-and-provenance.md)
- [Obsidian search and read tools (P4-05)](obsidian-search-and-read-tools.md)
- [FTS5 index and the memory package (P4-03)](fts5-index-and-memory-package.md)
