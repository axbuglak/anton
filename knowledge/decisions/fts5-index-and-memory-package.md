---
type: Decision
title: FTS5 index and the memory package (P4-03)
description: "New packages/memory with NoteSource and NoteAnalyzer ports (wired in apps/server), an FTS5 external-content index in migration 0004, quoted-term query sanitizing, unicode61 remove_diacritics 2, single-flight reindex and memory_disabled when no vault is set."
tags: [obsidian, memory, fts5, search, security, p4-03]
generated: { by: agent/mcp, at: "2026-12-08T12:00:00Z" }
status: stable
---

Recorded in docs/adr/0030-fts5-index-and-memory-package.md (ADR-0030). Verified on generated vaults and temp databases only. Real-vault queries in German, Ukrainian and English are a pending user item.

## Decision
- `packages/memory` imports only `domain` and `database`. It defines the `NoteSource` and `NoteAnalyzer` ports; `apps/server/src/memory` adapts the vault reader and `parseNote`/`chunkNote` to them.
- Index is a derived cache: tables `notes`, `note_chunks` and FTS5 `note_chunks_fts` (external content, triggers). Per-note transaction, chunks replaced as a set, unchanged hashes skipped, deleted notes removed, per-note errors stored as fixed codes only (never text or paths). A failed listing changes nothing.
- Search: user text is reduced to plain letter/digit words, operators dropped, then each term is quoted again by the store; bm25 with title and heading weights and a stable tie-break on path and offset; snippets are plain, bounded and untrusted.
- Tokenizer `unicode61 remove_diacritics 2`: `a` matches `ä`, Cyrillic is case-insensitive, but `ss` does not match `ß`, `е` does not match `ё`, no stemming.
- HTTP: `POST /api/v1/memory/reindex` (single-flight, counts only) and `GET /api/v1/memory/search`; 503 `memory_disabled` without a vault, 503 `memory_unavailable` when the vault cannot be listed.
- Benchmark (Apple M4, generated 5,000-note vault): first index 3.5 s, query p50 about 12 ms.

## Residual risks
Real-vault speed and shapes are unmeasured. Reindex runs inside one request. Notes stored in NFD form are not normalized in the index.

# Related Concepts
- [Note parsing and chunking (P4-02)](note-parsing-and-chunking.md)
- [Vault access and safe paths (P4-01)](vault-access-and-safe-paths.md)
