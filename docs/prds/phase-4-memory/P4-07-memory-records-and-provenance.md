# P4-07 — Memory records, provenance, review queue

**Phase:** 4 · **Depends on:** P4-03 · **Size:** M

## Goal
Structured long-term memories with provenance, separate from both raw conversations and the vault, with a review queue for anything uncertain.

## Scope
- Migration: `memories` (spec §12.2): content, category, source type and reference, origin (direct user statement, imported, model inference), confidence, review status, timestamps.
- Categories: semantic (facts and preferences) and episodic (conversation summaries). Operational memory stays in its own tables.
- Rules (spec §7.8): direct user statements can be saved as `confirmed`. Model inferences and imported facts are saved as `pending_review`. Nothing is promoted silently.
- Tools: `memory.remember` (medium risk, confirmation until P5), `memory.search` over confirmed memories (merged into the P4-03 search service as a second source).
- API: list, edit, confirm, reject, delete (spec §7.8: inspect, edit, delete).
- Sensitive-category guard: a configurable deny list of categories that are never auto-saved.

## Out of scope
Automatic extraction of candidates from conversations (a later PRD, once retrieval quality is measured).

## Design
- A memory is a record with a provenance value object. The origin enum drives the default review status in one function, which is unit-tested.
- Deleting a memory removes it from the index and from future context. Past conversation messages are untouched.

## Tasks
- [x] Migration 0005, repository (SQLite and in-memory, one contract suite), provenance rules ([ADR-0034](../../adr/0034-memory-records-and-provenance.md)).
- [x] Tool (`memory.remember` opt-in and unable to run until P5-01, `memory.search` low risk) and API routes (list, get, edit, confirm, reject, delete).
- [x] Tests: inference stays pending, a rejected memory is never retrieved, an edit keeps the audit trail, a sensitive category is refused.
- [ ] Manual verification (user): pending P5-01 and a model run, see `docs/live-checks.md`.

## Acceptance criteria
- Every memory has source, timestamp, origin and review status.
- Uncertain items never appear as confirmed facts.
- The user can list, edit and delete memories via the API.

## Status
Done and verified on temp SQLite and the fake provider only. `memory.remember` is registered only with `MEMORY_REMEMBER_ENABLED=true` and cannot execute before the P5-01 policy. `memory.search` is its own tool (not a second source behind `obsidian.search`), see ADR-0034.

## Verification
"Remember that I prefer X": the memory appears as confirmed with the conversation as its source. A model-inferred memory appears in the review queue.

Spec refs: FR-005, §7.2–§7.4, §7.8.
