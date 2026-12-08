# P4-03 — FTS5 index and rebuild

**Phase:** 4 · **Depends on:** P4-02, P2-01 · **Size:** M

## Goal
Fast full-text search over the vault, stored in SQLite and fully rebuildable from the files.

## Scope
- Migration: `notes` (path, hash, title, mtime, status, error), `note_chunks`, and an FTS5 virtual table over chunk text, title and heading path.
- `Indexer.indexNote(path)` and `Indexer.rebuildAll()`. Unchanged hashes are skipped. Deleted notes are removed. Errors are recorded per note and do not abort the run.
- `SearchService.search(query, limit)` returns ranked chunks with path, heading path, snippet and score. Query input is sanitized for FTS syntax.
- Tokenizer choice tested against German, Ukrainian and English samples (diacritics, Cyrillic).
- `POST /api/v1/memory/reindex` and `GET /api/v1/memory/search` (spec §10.3).

## Out of scope
File watching (P4-04), semantic search (P4-11).

## Design
- Index is a derived cache. Dropping the tables and rebuilding must give the same results.
- Writes to the index happen in transactions per note.
- `SearchService` is an interface, so semantic search can be combined behind it later (**Strategy**).

## Tasks
- [x] Migration, indexer, search service.
- [x] Tests: rebuild equals incremental, FTS special characters are safe, Cyrillic search works, ranking is deterministic.
- [x] Benchmark script: index and query latency on a generated 5k-note vault. Record the results in the docs. (`pnpm memory:bench`, results in ADR-0030: first index 3.5 s, query p50 about 12 ms on an Apple M4.)

## Acceptance criteria
- Search returns relevant paths and snippets.
- The index can be dropped and rebuilt with identical results.
- A single bad note does not break the run.

## Verification
Run reindex on the real vault, try a few real queries in German, Ukrainian and English. **Pending (user)**: see `docs/live-checks.md`.

Spec refs: FR-005, §4.4, §7.6, §7.7, §17.3 (FTS5 benchmark).
