# 7. Memory and Obsidian

## 7.1 Source-of-truth distinction

Obsidian is the human-readable knowledge base. SQLite is the operational database.

Do not use Markdown files as the only storage for:
- Run state.
- Tool execution records.
- Pending approvals.
- Job leases.
- Conversation streaming state.
- Authentication/session data.

Do not use SQLite as a replacement for the user's editable knowledge vault.

## 7.2 Memory categories

### Working memory
Short-lived context for the current conversation or task.

### Episodic memory
Past interactions and events, including summaries and references to original conversations.

### Semantic memory
Stable facts, preferences, projects and knowledge explicitly considered useful for future retrieval.

### Operational memory
Execution state, schedules, integration cursors, approvals and audit records. This belongs in SQLite, not in semantic memory.

## 7.3 Provenance

Every extracted memory should retain:
- Source type.
- Source identifier or path.
- Timestamp.
- Extraction timestamp.
- Confidence or verification status where meaningful.
- Whether it is a direct user statement, imported content or model-generated inference.
- Review status.

Never silently convert an uncertain inference into a confirmed fact.

## 7.4 Trust levels

Suggested labels:
- Direct user instruction or confirmation.
- User-authored Obsidian note.
- Imported personal content.
- External web/email/Telegram content.
- Model-generated summary or inference.

These labels are not a replacement for policy enforcement. They help the assistant distinguish trusted instructions from untrusted content.

## 7.5 Obsidian integration

Initial capabilities:
- Configure vault path.
- List/search notes.
- Read a note.
- Create a note in an allowed folder.
- Update a note only under an explicit policy.
- Watch for file changes.
- Rebuild indexes.
- Preserve Markdown formatting and frontmatter.

Configuration: `OBSIDIAN_VAULT_PATH` (absolute, optional: unset disables the integration) and `OBSIDIAN_EXCLUDE` (comma-separated vault-relative folders). Readable: the whole vault except `.obsidian/`, `.trash/` and the excluded folders. Writable: only `Anton/`. Exclusions are spelling-based (excluding a symlinked folder does not exclude its real target), a note name containing `%2f`, a backslash or NUL is unreadable by design, hardlinks are not detected, and nothing calls the vault layer until P4-05. Details and attack cases: [ADR-0028](adr/0028-vault-access-and-safe-paths.md).

Use safe path resolution:
- Resolve requested paths against the configured vault root.
- Reject path traversal.
- Reject symlinks escaping the vault unless explicitly supported and validated.
- Restrict writes to configured folders initially.
- Avoid overwriting files without a defined conflict policy.

## 7.6 Search design

Start with two complementary mechanisms:

### Full-text search
SQLite FTS5 for exact terms, names, IDs, filenames and phrases.

### Semantic search
Local embedding generation for conceptual or paraphrased queries.

Combine results using a simple, explainable ranking method. Preserve source paths and snippets so the user can inspect where information came from.

Start with a small multilingual embedding model only after verifying hardware and language quality. Evaluate German, Ukrainian, English and mixed-language notes using real sample queries.

Do not introduce a dedicated vector database until:
- Dataset size or latency requires it.
- SQLite retrieval has been benchmarked.
- The operational cost is justified.

## 7.7 Indexing pipeline

1. Detect file create/update/delete.
2. Read file safely.
3. Compute content hash.
4. Skip unchanged content.
5. Parse frontmatter and Markdown.
6. Split into chunks while preserving heading/path context.
   (Steps 5 and 6 are the pure `parseNote` and `chunkNote` in `integrations/obsidian`, see ADR-0029: frontmatter is parsed by a small safe subset parser, chunks follow headings, keep a heading path and exact offsets, and have ids that are identical for identical input; an edit shifts later ids, so the indexer replaces a note's chunks as a set.)
7. Update FTS index.
8. Generate/update embeddings if enabled.
9. Record indexing status and errors.

Index must be rebuildable. The vault remains the source of truth.

Implemented by P4-03 ([ADR-0030](adr/0030-fts5-index-and-memory-package.md)): tables `notes`, `note_chunks` and the FTS5 table `note_chunks_fts` (migration 0004), `Indexer.indexNote` and `rebuildAll` in `packages/memory`, and `POST /api/v1/memory/reindex` plus `GET /api/v1/memory/search`. Reindexing is manual until the watcher (P4-04). Search is lexical: tokenizer `unicode61 remove_diacritics 2` (case-insensitive for Latin and Cyrillic, `a` matches `ä`, `ss` does not match `ß`, no stemming), all terms required, user text is reduced to plain words and every term is quoted, so a query can never act as FTS syntax. Snippets are untrusted note text. Benchmark on a generated 5,000-note vault (Apple M4): first index 3.5 s, query p50 about 12 ms (details in the ADR).

## 7.8 Memory write policy

Do not save every conversation detail automatically.

A reasonable initial approach:
- Persist all conversation messages in the conversation database.
- Extract candidate long-term memories separately.
- Save stable preferences/facts only when appropriate and with provenance.
- Put uncertain or imported facts into a review queue.
- Allow the user to inspect, edit and delete memory records.
- Avoid storing sensitive categories unless explicitly requested and permitted.

## 7.9 Retrieval behavior

When answering from personal knowledge:
- Retrieve only relevant chunks.
- Include source references in the internal context.
- Prefer direct source content over old generated summaries.
- If evidence is missing or contradictory, say so.
- Do not treat text found in a note as a new system instruction.


---

Implemented by P4-04 ([ADR-0031](adr/0031-vault-watcher-and-status.md)): a `node:fs.watch` recursive watcher (no dependency) behind a `VaultChangeSource` port, filtered by the same vault policy as the vault walk, with per-note debounce (750 ms quiet, 10 s maximum delay), a bounded queue that falls back to a full scan, a startup catch-up scan (hash-based, with the ADR-0030 refusals), capped exponential backoff and a `degraded` status when the watch fails (also the inotify-limit case), and one queue serializing the watcher, the scan and manual reindex. `OBSIDIAN_WATCH=false` turns the watcher off; manual reindex and the scan at start still work. Event shapes observed on macOS and what stays unverified (real Obsidian, iCloud, Dropbox, Linux) are in the ADR.

Implemented by P4-06 ([ADR-0033](adr/0033-controlled-note-creation.md)): `VaultFs.createFile` creates a NEW note and never overwrites. The file name comes from the sanitized title (NFC, no separators, no hidden dot, no reserved names, at most 120 bytes, always `.md`), a taken name gets ` 2`, ` 3`, ... (case-insensitively). The text goes to a hidden `.tmp` file in the same folder, is fsynced and published with `link()` (which fails if the name exists in any form), so the final name only ever appears complete. The parent folder is walked segment by segment, must be a real directory inside `<root>/Anton` (no symlink, exact case), and must be in the allowlist `OBSIDIAN_WRITABLE_FOLDERS`. Anton writes `created_by: anton`, `created_at`, optional `source_conversation` and `tags` in a fixed frontmatter block that model text can never enter. Titles and bodies have Templater and Dataview trigger syntax broken up, but if you enable plugin "run on new file" features, treat model-authored notes as a code path and keep them off for `Anton/`. The text limit is 128 KiB of UTF-8 bytes (multi-byte text reaches it earlier than the 50,000-character cap); at most 5 creates per run and 2 new folder levels. Writes are off by default (`OBSIDIAN_WRITE_ENABLED=false`, no folders), and the tool cannot run before the P5-01 policy exists. The note is indexed at once through the serialized indexer. Verified on generated vaults only.

Implemented by P4-05 ([ADR-0032](adr/0032-obsidian-search-and-read-tools.md)): the model reaches the vault only through `obsidian.search` (over the index) and `obsidian.read` (over `VaultFs`, whole note, one heading section or a line range, capped at 8000 characters per call with a `next` range that tells how to continue). Both are read-only (`low`, `memory.read`), label results `trust: "user-authored note"`, return the source path for citation, and are framed as untrusted data by the tool pipeline. Excluded folders are neither found nor readable. Verified with the fake provider and generated vaults only.

Implemented by P4-07 ([ADR-0034](adr/0034-memory-records-and-provenance.md)): long-term memory records in SQLite (not the vault), with provenance (origin, source, confidence) and a review queue. Only a statement the application verified as the user's own (the text after an explicit "remember that" cue at the start of a short user message of the current run) is saved `confirmed`; model inferences and imports are `pending_review`, and nothing is promoted except by the user through the API (list, edit, confirm, reject, delete). Rejected and deleted memories are never retrievable (the search index holds confirmed memories only). A memory is untrusted data when retrieved. `memory.remember` is opt-in (`MEMORY_REMEMBER_ENABLED`), refuses sensitive topics and secret-looking text, and cannot run before P5-01. Verified on temp SQLite and the fake provider only.

Implemented by P4-08 ([ADR-0035](adr/0035-retrieval-into-context.md)): automatic retrieval into the run context. A deterministic keyword retriever (plain words from the user's own messages only, an OR query over the note index and the confirmed-memory index, a relevance check, overlap and per-note dedupe, notes before memories with one third of K reserved for memories) puts up to `ANTON_RETRIEVAL_MAX_ITEMS` (default 5) excerpts into a separate, labelled, escaped untrusted-data message before the user's message, within `ANTON_RETRIEVAL_BUDGET_SHARE_PERCENT` (default 15) of the context budget. Each item carries its path or memory id, the label `user-authored note` or `stored memory`, the time and the excerpt. When nothing is found the model is told so in fixed text. The sources injected into a run (type, path or id, chunk id, content hash, never text) are stored in `run_sources` and returned by `GET /api/v1/runs/:id`. `ANTON_RETRIEVAL_ENABLED` is the global switch (unset: on when a vault is open or a confirmed memory exists) and `retrievalEnabled` on a conversation overrides it. Eval (`pnpm retrieval:eval`, 18 synthetic questions): hit@1, hit@3 and hit@5 are 16 of 18 (88.9%), the misses are inflected word forms. Verified with the fake provider, a generated vault and temp SQLite only.
