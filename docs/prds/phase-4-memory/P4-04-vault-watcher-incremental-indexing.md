# P4-04 — Watcher and incremental indexing

**Phase:** 4 · **Depends on:** P4-03 · **Size:** M

## Goal
Keep the index current as the user edits notes in Obsidian, with an explicit reindex as the safe fallback.

## Scope
- File watcher on the readable folders (debounced, coalescing bursts, ignoring temp and sync-conflict files).
- Events map to `indexNote` or `removeNote`. Renames are handled as remove plus add.
- Startup catch-up scan that compares mtime and hash against the index, so changes made while Anton was off are picked up.
- Config switch to disable the watcher (for Linux hosts where inotify limits or network mounts are a problem).
- Index status endpoint: counts, last run, last errors.

## Out of scope
Write conflict handling (P4-06).

## Design
- The watcher is an adapter behind a `VaultChangeSource` interface, so tests can drive it with fake events.
- Failures never crash the server. The watcher logs, backs off and the next full scan repairs drift.

## Tasks
- [ ] Implement the watcher adapter and debouncer.
- [ ] Catch-up scan on boot.
- [ ] Tests with a fake change source plus one real-filesystem integration test on a temp vault (create, edit, rename, delete, burst).
- [ ] Document the Obsidian sync behavior found during testing.

## Acceptance criteria
- Editing a note makes its new text searchable within a few seconds.
- Notes changed while the server was off are indexed at startup.
- Disabling the watcher leaves manual reindex working.

## Verification
Edit a note in Obsidian while the server runs, and search for the new text.

Spec refs: §7.5, §7.7, §17.3 (watcher behavior).
