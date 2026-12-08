---
type: Decision
title: Vault watcher, catch-up scan and index status (P4-04)
description: "node:fs.watch recursive watcher behind a VaultChangeSource port (no dependency), vault policy applied once in the adapter, per-note debounce, bounded queue with scan fallback, hash-based startup scan, backoff and degraded state, one serialized index queue, OBSIDIAN_WATCH and GET /memory/status."
tags: [obsidian, memory, watcher, security, p4-04]
generated: { by: agent/mcp, at: "2026-12-08T13:00:00Z" }
status: stable
---

Recorded in docs/adr/0031-vault-watcher-and-status.md (ADR-0031). Verified with fakes, generated vaults and the real filesystem of one macOS machine only. Real Obsidian, synced folders and Linux inotify are unverified (pending user items in docs/live-checks.md).

## Decision
- The `VaultChangeSource` port lives in `packages/memory` (consumer), the `fs.watch` adapter in `integrations/obsidian` (needs the vault policy, which it calls for every event so exclusions exist in one place). `apps/server` wires them.
- `node:fs.watch` with `recursive: true` (Node 24 supports it on macOS, Windows and Linux), no chokidar. Events are only hints: the indexer reads the truth from disk. macOS reports in-place edits and creates as `rename`, folder moves give no events for their notes, so those request a full scan.
- Per-note debounce (750 ms quiet, 10 s max delay), at most 500 pending paths then one full scan. Temp, `.icloud`, `~`, sync-conflict and non-`.md` names are filtered by the adapter; the scan still sees real notes among them.
- Startup catch-up is `rebuildAll()` without force (hash compare, ADR-0030 refusals keep a vanished vault from purging). No mtime-first skipping.
- Watch failure: state `degraded`, capped exponential backoff (1 s to 5 min), each attempt followed by a scan. Inotify limits degrade, never crash. Close stops timers and the watch before the database closes.
- One promise queue serializes watcher, scan and manual reindex.
- `OBSIDIAN_WATCH=false` disables the watcher. `GET /api/v1/memory/status` returns counts, last run, watcher state and the last 5 fixed error codes, never a path or content.

## Residual risks
Real Obsidian save behavior, sync tools and Linux inotify limits are unobserved. Status errors reset on restart.

# Related Concepts
- [FTS5 index and the memory package (P4-03)](fts5-index-and-memory-package.md)
- [Vault access and safe paths (P4-01)](vault-access-and-safe-paths.md)
