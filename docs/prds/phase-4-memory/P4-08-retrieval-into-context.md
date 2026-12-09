# P4-08 — Retrieval into agent context

**Phase:** 4 · **Depends on:** P4-05, P4-07, P3-05 · **Size:** M

## Goal
Automatically include a small amount of relevant memory and note content in a run's context, with provenance and untrusted-data framing.

## Scope
- A `Retriever` step in the context builder (P3-05): query formed from the latest user message plus recent turns, top-K chunks and memories, within a context budget share.
- Each item is formatted with source path or memory ID, trust label and timestamp, inside a labelled data block.
- Preference order (spec §7.9): direct source chunks over generated summaries. Conflicts or missing evidence are noted for the model.
- Config switch and per-conversation toggle to turn retrieval off.
- The sources used are recorded on the run (IDs only), shown in the UI later.

## Out of scope
Semantic ranking (P4-11). LLM query rewriting.

## Design
- `Retriever` is an interface (**Strategy**). The default is FTS-based. A hybrid retriever can replace it later.
- Retrieval never runs tools. It is a deterministic read of the index.

## Tasks
- [x] Implement the retriever and plug it into `buildContext` (ADR-0035).
- [x] Tests: budget respected, sources labelled, a poisoned note stays framed as data, no retrieval when the toggle is off.
- [x] A small eval set (10–20 real-style questions with expected note paths) and a script that reports hit rate. The result is saved in the docs (18 synthetic questions, hit@5 16 of 18; the eval is synthetic and small).

## Acceptance criteria
- Answers about vault content cite paths that exist.
- Retrieved text never appears outside a labelled block.
- The eval script runs and reports hit@k.

## Verification
Ask a question whose answer lives only in a note, without naming the note.

Spec refs: §6.7, §7.9, §9.6.

## Status
Done with the fake provider, a generated vault and temp SQLite. Not done: the Verification step above against the real vault and the real gateway (pending user, `docs/live-checks.md`), and a web UI toggle for the conversation setting (the API and the stored setting exist; a sources view can read `GET /api/v1/runs/:id`).
