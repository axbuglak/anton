---
type: Decision
title: "SQLite for operations, Obsidian for knowledge"
description: SQLite holds operational state; the Obsidian vault is the human-readable source of truth and is never the operational database.
tags: [sqlite, obsidian, storage, fts5]
generated: { by: agent/mcp, at: "2026-12-02T03:50:12Z" }
status: stable
---

SQLite (WAL, foreign keys, FTS5) stores conversations, messages, runs, tool executions, approvals, jobs, audit events, memory records, integration metadata and sync cursors. Obsidian holds notes.

## Rules
- Run state, approvals, job leases, sessions and streaming state never live only in Markdown.
- The search index (FTS5 and any embeddings) is derived data and must be rebuildable from the vault.
- Migrations are numbered and transactional; the database is never recreated or silently reset; a backup is taken before migrating.
- Back up with the SQLite online backup API or VACUUM INTO, never by copying a live WAL database. A backup is unverified until restored once.
- IDs are prefixed ULIDs; timestamps are UTC ISO strings.
- Vector search: brute-force cosine in SQLite first. Add semantic search only if the eval set shows FTS misses real queries (PRD P4-11).

## Implementation (P2-01)
The foundation is built on the built-in `node:sqlite` (Node >=24.15), default file `storage/anton.sqlite`. The pre-migration backup uses VACUUM INTO and lives on the same disk. FTS5 was seen working on the development machine only; verify it on Linux in P4-03. Details: [SQLite foundation on node:sqlite (P2-01)](sqlite-foundation.md).

# Related Concepts
- [Obsidian vault access policy](obsidian-vault-policy.md): vault access rules built on the storage split
- [SQLite foundation on node:sqlite (P2-01)](sqlite-foundation.md): the implemented database layer
