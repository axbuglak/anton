# P4-02 — Note parsing and chunking

**Phase:** 4 · **Depends on:** P4-01 · **Size:** M

## Goal
Turn a Markdown note into structured, searchable chunks that keep heading context and provenance.

## Scope
- Parse frontmatter (YAML), title, tags, wiki-links and headings. Preserve the original text untouched.
- Chunking by heading, with a max size and small overlap for long sections. Each chunk keeps: note path, heading path (e.g. `Project > Plan > Risks`), char offsets, content hash.
- Note-level content hash for change detection.
- Robust to malformed frontmatter, empty notes, huge notes, mixed German, Ukrainian and English text.

## Out of scope
Indexing (P4-03), embeddings (P4-11).

## Design
- Pure functions: `parseNote(text)` and `chunkNote(parsed, options)`. No I/O, so they are easy to test and fuzz.
- Chunk IDs are derived from path and offsets, and are identical for identical input (an edit shifts later ids, so the indexer replaces a note's chunks as a set).

## Tasks
- [x] Implement the parser and chunker.
- [x] Table tests with fixture notes (nested headings, code blocks, tables, frontmatter edge cases, non-Latin text).
- [x] Property test: concatenated chunks cover the note without loss (seeded, no dependency).

## Acceptance criteria
- Chunks carry heading path and offsets.
- Malformed frontmatter yields a note with a parse warning, never an exception.
- Same input gives identical chunk IDs.

## Verification
Unit tests done. Pending (user): run the chunker on a sample of the real vault and eyeball chunk sizes (no content is committed), see `docs/live-checks.md`.

Spec refs: §7.7 steps 2–6.
