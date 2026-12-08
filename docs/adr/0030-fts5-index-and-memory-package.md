# ADR-0030: FTS5 index and the memory package

- Status: Accepted
- Date: 2026-12-08

## Context

P4-03 needs fast full-text search over the vault, stored in SQLite and rebuildable from the files. `packages/memory` did not exist. The architecture table lets `memory` import only `domain` and `database`, so it cannot import `integrations/obsidian`, where the vault reader (ADR-0028) and the parser and chunker (ADR-0029) live. Not known: how the real vault behaves (sizes, languages, folder shapes). Everything below is verified on generated vaults and temp databases only.

## Decision

### Package and ports

- New package `packages/memory` (`@anton/memory`, depends on `domain` and `database`, lint boundary already declared). It owns two small ports and no vendor or Node file access:
  - `NoteSource`: `list()` (path and modification time, sorted, no bodies) and `read(path)`. It throws `NoteSourceError` with a fixed code (`not_found`, `not_readable`, `too_large`, `too_many_notes`, `too_deep`, `unavailable`, `read_failed`) and fixed text.
  - `NoteAnalyzer`: `analyze(path, text)` returns the content hash, the title and the chunks as plain types (`IndexedChunk` in `domain`). Pure and synchronous.
- `apps/server/src/memory` is the only place that wires them: `createNoteSource` adapts `VaultFs` (mapping every `VaultError` code to a fixed `NoteSourceError`), `createNoteAnalyzer` adapts `parseNote` and `chunkNote`. This resolves the open consequence of ADR-0029 without moving code. The vault policy (read all except `.obsidian/`, `.trash/` and `OBSIDIAN_EXCLUDE`) is enforced by the vault, so the source only yields readable notes.
- The store contract `NoteIndexStore` and its types live in `domain` (like the other repositories), the SQLite implementation in `packages/database/src/memory`. `memory` holds the indexer, the query sanitizer and the `SearchService`.

### Schema (migration 0004)

- `notes` (path PK, content hash, title, mtime, status `indexed|failed`, fixed error code `too_large|read_failed|analysis_failed`, indexed_at). CHECKs make a row coherent: indexed has a hash and no error, failed has an error and no hash.
- `note_chunks` (seq rowid, id, note path, title copy, heading path, offsets, hash, text), foreign key to `notes` with RESTRICT, so a chunk can never outlive its note and the FTS delete trigger always runs.
- `note_chunks_fts`: FTS5, external content over `note_chunks`, columns text, title, heading path, kept in step by insert and delete triggers.
- Derived cache: emptying the tables (or dropping the FTS table and issuing `'rebuild'`) and reindexing gives identical results. Tests prove both. Forward-only like the other migrations.
- FTS5 is enabled in the project's Node build: Node 24.21 with SQLite 3.53.4 creates FTS5 tables and `bm25`/`snippet` work with no extension.

### Indexer

- `rebuildAll()`: list, then for each note `indexNote`, yielding to the event loop between notes (`setImmediate`), then remove index rows whose note is not in the listing. `indexNote(path)`: read, analyze, skip when the stored hash is equal (only the mtime is refreshed), otherwise replace the note row and its chunks in one transaction. Chunk ids shift on edits (ADR-0029), so chunks are always replaced as a set.
- A note that cannot be read or analyzed is recorded with a fixed code and the run goes on. The error is dropped, never stored: it could quote note text. A `not_found` or `not_readable` note (deleted, moved, newly excluded) is removed from the index.
- Run-level failures throw `MemoryIndexError` before anything is changed (`too_many_notes` above 50,000 notes or the vault's own listing limit, `too_deep`, `vault_unavailable`, `listing_failed`), so a broken vault never empties the index.

### Safety rules and versioning (review round)

- Migration 0004 was edited in place instead of adding 0005: it has not been released, so there is no applied checksum to protect. It now also holds `notes.index_version`, the error code `store_failed`, and a BEFORE UPDATE trigger on `note_chunks` that aborts (chunks are replaced, never edited; an UPDATE would desync the external-content FTS table).
- `INDEX_VERSION` (constant in `packages/memory`) is stored per note. A different version counts as changed and re-indexes. BUMP IT when the analyzer output, chunk options or tokenizer settings change. `rebuildAll({ force: true })` (HTTP: `POST /reindex?force=true`, validated `true|false`) re-indexes every note regardless and also allows an empty listing to empty the index.
- Per-note store errors never abort a run. A path over 1024 characters is counted as failed before the store is touched, an mtime the store would refuse is clamped to the epoch, a store exception is recorded as `store_failed`, and if recording itself throws the note is only counted as failed. The deletion pass and the single-flight release (a `finally`) always run.
- Failure rule: a permanent failure removes the note (`not_found`, `not_readable`, which also covers newly excluded notes, paths that leave the vault and non-notes). A parse failure (`analysis_failed`) or `too_large` drops the chunks and records a failed row. A transient failure (`read_failed`, `store_failed`) of an already indexed note KEEPS its older chunks (stale beats gone) and sets only the error code on the still `indexed` row; a clean re-index clears it.
- Data-loss guards: an empty listing while the index has notes throws `vault_empty_refused` (503 `memory_unavailable`) unless forced. The vault walk now reports how many directories it skipped (`VaultFs.listNotesReport`); a skipped directory makes the whole deletion pass skip (`skippedDeletion: true` in the result and the HTTP response). An unreadable vault ROOT is a listing failure, not an empty vault.
- Exclusions added after indexing: at server start a purge-only pass (`purgeRemoved`: listing only, same refusals) removes rows no longer in the readable listing, so they are not searchable until the next manual reindex. A refusal is logged as a fixed code and leaves the rows.
- Search hits: `path`, `title` and `headingPath` get the same control and bidi cleaning as the snippet. They are still untrusted: framing them as data in prompts is a P4-05/P4-08 rule.
- Operator words (`and or not near`) are searched as literal words: every term is quoted, so this is safe, and a note may contain them. A query with no terms returns no hits.
- `already_running` is HTTP 200: it is a normal outcome of a single-flight request, not an error, and the client already branches on `outcome`.

### Search

- `toSearchTerms(query)` keeps the first 500 characters, normalizes to NFC and extracts runs of letters, digits and combining marks (the classes unicode61 keeps). Operator words (`AND OR NOT NEAR`) are dropped, duplicates removed, at most 12 terms of at most 64 characters. The result contains no quote, star, colon, bracket, caret, minus or NUL. `title:x` becomes the two words `title` and `x`, not a column filter.
- The store then quotes every term again (`"` doubled, NUL removed) and joins them with spaces (all terms required). Two independent defences: user text is never concatenated into MATCH syntax. `ParsedNote` strings (titles, headings) only reach FTS as indexed content, never as a query.
- Ranking: `bm25` with column weights text 1, title 3, heading path 2, then a stable tie-break on path, offset and chunk id. Score is the negated bm25 (higher is better). The title is indexed with every chunk of its note, so a title word matches all chunks of that note.
- Snippets come from FTS5 `snippet` (24 tokens), then are flattened to one line, control and bidi format characters are removed, bounded to 240 characters, never cutting a surrogate pair. Snippets and titles are untrusted data. The DTO and the API doc say so; whoever shows them to a model (P4-05) must frame them.
- `limit` default 10, maximum 50.

### Tokenizer: `unicode61 remove_diacritics 2`

Measured with `node:sqlite` on German, Russian, Ukrainian and English samples (tests in `packages/memory/src/tokenizer.test.ts`):

| Query                                              | Result                          | Why                                                                                                                                                                                            |
| -------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `madchen`, `MÄDCHEN`, `uber`, `cafe`               | match `Mädchen`, `über`, `Café` | remove_diacritics 2 strips Latin marks, so a user without umlauts on the keyboard still finds the note                                                                                         |
| `strasse`                                          | does NOT match `Straße`         | unicode61 does not fold `ß` to `ss`. Accepted: `Straße` matches itself, in any case                                                                                                            |
| `maedchen`                                         | does NOT match `Mädchen`        | no `ae/oe/ue` expansion. Accepted                                                                                                                                                              |
| `привет`, `ПРИВЕТ`, `Привіт`, `київ`               | match regardless of case        | Unicode case folding covers Cyrillic                                                                                                                                                           |
| `йод` vs `иод`, `ёлка` vs `елка`, `їжак` vs `ежак` | distinct                        | Cyrillic letters with a breve, diaeresis or two dots are separate letters in unicode61 (not stripped). Good for Ukrainian `ї`/`і`; the cost is that a Russian typed `е` for `ё` will not match |
| `jump` vs `jumps`                                  | distinct                        | No stemming. Accepted: FTS5 is for exact terms, names and IDs (spec 7.6). Semantic and fuzzy matching belong to P4-11                                                                          |

`remove_diacritics 1` and `2` behave the same on these samples; 2 is chosen as the one that also handles decomposed (NFD) input correctly. A decomposed query is NFC-normalized before tokenizing. Notes stored in NFD are not normalized: the vault path layer is NFC, note bodies are as written. Known limit, recorded as a risk.

### HTTP

- `POST /api/v1/memory/reindex`: 200 `{ outcome: "completed", indexed, unchanged, removed, failed }` or `{ outcome: "already_running" }`. Single-flight in the server service (a flag): a concurrent call reports the running state instead of queueing, the simplest option. Counts only, never a path or content. A run-level `MemoryIndexError` (vault gone, too many notes, too deep) answers `503 memory_unavailable` with fixed text, and the code is logged.
- `GET /api/v1/memory/search?q=&limit=`: 200 `{ hits: [{ chunkId, path, title, headingPath, snippet, score }] }`. `q` is required, at most 500 characters; unknown parameters are rejected (strict schema).
- No vault configured, or the configured vault cannot be opened at start: both endpoints answer `503 memory_disabled`; the server still starts and logs only a fixed code. New API error codes `memory_disabled` and `memory_unavailable` in `@anton/shared`; `apps/web` got fixed messages for them because its message table is exhaustive.
- Both sit behind the existing loopback Host and Origin policy. The routes need no model. Typed DTO schemas and `searchMemory` and `reindexMemory` on the api-client follow the existing convention.
- No tool is registered (P4-05). The index is not updated by a watcher yet (P4-04): reindex is manual. Reindexing also runs in the request, so a very large vault keeps one HTTP request open; acceptable for a personal, loopback API, and a background job is a later option.

## Alternatives

- Import `integrations/obsidian` from `memory` and relax the lint table: rejected, it breaks the dependency rule that lint enforces.
- Move parser and chunker into `memory`: rejected for now, ADR-0029 and ADR-0028 keep the vault layer in the integration, and the ports are about 40 lines.
- Contentless or standalone FTS table: external content avoids storing the text twice and keeps `note_chunks` as the one source for snippets.
- `trigram` tokenizer: handles substrings and `ß`/`ss`-like fuzziness poorly, costs about 3x the index size. Rejected.
- Porter stemmer: English only and wrong for German and Russian. Rejected.
- Pass user text as `MATCH ?` directly with an operator blacklist: rejected, one missed case is a syntax error or a column filter. Quoting every term is by construction.
- A queued reindex or a 409 for the second call: a flag and a typed `already_running` body is simpler, and the client already has the answer it needs.
- Store the error message: rejected, SQLite and OS messages can carry paths or text.

## Consequences

- Search is lexical: exact words (diacritic-insensitive, case-insensitive), all terms required, no stemming, no phrase or prefix queries from users. Semantic search (P4-11) will sit behind `SearchService`.
- `ß` and `ss` do not match each other, and `ё` and `е` do not either.
- The title is copied into every chunk row: some duplication, but the FTS table needs it per document.
- Every `reindex` re-reads and re-hashes every note. The unchanged path is cheap compared to a first index but not free (see the benchmark). The watcher (P4-04) will avoid full scans.
- A single run holds the vault listing in memory (at most 50,000 notes here, 100,000 in the vault layer).
- Known limits: reindex runs inside one HTTP request. A single large note can stall the event loop for its parse time (notes are capped at 1 MiB by the vault layer, and the loop yields between notes, not inside one). Search is synchronous SQLite on the main thread (about 12 ms on the benchmark). A background job or worker is a later option if either shows up in real use.
- Real-vault behavior (sizes, languages, speed on the real machine) is unverified: pending user item in `docs/live-checks.md`.

## Benchmark (spec 17.3)

Run `pnpm exec tsc -b tsconfig.build.json` first: the script runs from source, but workspace packages load through their built `dist/`, which Vitest does not use (it aliases to `src`), so a stale `dist/` fails with `listing_failed`.

`pnpm memory:bench 5000` (`apps/server/src/cli/memory-benchmark.ts`): generated vault of 5,000 notes (13.8 million characters, 25,000 chunks, mixed German, Ukrainian, Russian and English words, 4 sections per note), temp database, run once on an Apple M4 (10 cores, 16 GB), Node 24.21, SQLite 3.53.4, internal SSD, no other load. Caveat: this is a development Mac, not the deploy target (mini-PC or Raspberry Pi), and the vault is synthetic.

| Measure                                    | Result                    |
| ------------------------------------------ | ------------------------- |
| First index (cold), 5,000 notes            | 3.5 s                     |
| Second index, all unchanged                | 1.5 s                     |
| Query p50 / p95, 10 hits, one to two terms | about 12 ms / 13 to 15 ms |
| Query with no hit                          | about 0.02 ms             |

The query time is dominated by `snippet()` and the join over the best 10 of a very common term (every note matches); rare terms are far faster. Well inside the 250 ms goal on this machine; re-measure on the target hardware before relying on it.
