---
type: Decision
title: Memory records, provenance and the review queue (P4-07)
description: "memories table with app-decided origin and review status, a cue-at-start user-statement rule, review API, memory.search as its own low-risk tool, memory.remember opt-in and unable to run until P5-01, sensitive-topic and secret guards."
tags: [memory, provenance, tools, security, p4-07]
generated: { by: agent/mcp, at: "2026-12-09T13:00:00Z" }
status: stable
---

Recorded in docs/adr/0034-memory-records-and-provenance.md (ADR-0034). Verified on temp SQLite and the fake provider only. Never run with the real gateway (pending user item in docs/live-checks.md, and `memory.remember` needs P5).

## Decision
- The model never states origin, review status or confidence: the `memory.remember` schema has no such fields. One pure function (`provenanceDefaults`) maps origin to status: only `direct_user_statement` is `confirmed`, imports and model inferences are `pending_review`.
- The application decides the origin: the source is the current run's own user message (no model-supplied id), short (500 characters, 2 lines), not a question, beginning with an explicit remember cue, and the memory equals the text after the cue. Anything else, including a cue-less sentence, a negation or a quotation, is `model_inference` and goes to review.
- Nothing is promoted silently. Only the user, through the API, confirms, rejects (also back to confirmed), edits or deletes. A user edit keeps the status, any other actor's edit resets a confirmed memory.
- `memory.search` is a separate low-risk tool over confirmed memories only (FTS5 over a view of confirmed rows, one update trigger with ordered statements), labelled `trust: stored memory` and framed as untrusted. `memory.remember` is medium risk, registered only with `MEMORY_REMEMBER_ENABLED=true`, `memory.write` never granted, so it cannot run before P5-01 (same decision as ADR-0033).
- Guards: configurable denied topics (`MEMORY_DENIED_CATEGORIES`, `credentials` always), secret-looking content refused, limits per run and per review queue. Audit rows hold ids, actor, statuses and content hashes only.

# Related Concepts
- [Controlled note creation (P4-06)](controlled-note-creation.md)
- [Obsidian search and read tools (P4-05)](obsidian-search-and-read-tools.md)
- [FTS5 index and the memory package (P4-03)](fts5-index-and-memory-package.md)
