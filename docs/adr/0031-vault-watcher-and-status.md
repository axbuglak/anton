# ADR-0031: Vault watcher, catch-up scan and index status

- Status: Accepted
- Date: 2026-12-08

## Context

P4-03 left the index stale until someone called `POST /memory/reindex`. P4-04 keeps it current while the user edits notes in Obsidian, picks up changes made while Anton was off, and shows what the index is doing. Constraints: lint's import table (`memory` may import only `domain` and `database`, `integrations` only `domain`, `tool-registry` and `shared`), failures must never crash the server, and nothing may purge the index because a vault vanished (ADR-0030). Everything here is verified on generated temp vaults on one macOS machine. Linux (inotify) and real iCloud, Dropbox or Obsidian behavior are unverified.

## Decision

### Ports and where things live

- `VaultChangeSource` and `VaultChangeListener` (`onNoteChanged(path)`, `onRescanNeeded()`, `onFailure(code)`) are ports in `packages/memory/src/ports.ts`, next to `NoteSource`, because the watcher logic that consumes them lives in `memory`. Codes are fixed (`watch_failed`, `watch_limit`).
- The real-filesystem adapter `createFsChangeSource` lives in `integrations/obsidian`, because it needs the vault policy. The integration cannot import `memory`, so it declares a structurally identical interface, and TypeScript checks the match where `apps/server` wires them. No second implementation of exclusions exists: the adapter calls `createVaultPolicy(...).canRead` for every event, the same function the vault walk uses. A path that is not readable never leaves the adapter.
- `createVaultWatcher` (debounce, coalescing, bounded queue, backoff, state) is in `packages/memory`, pure over the port, with injectable timing and fake-timer tests. `serializeIndexer` (one promise queue) wraps the real indexer.
- `apps/server/src/memory` wires it all. `MemoryService` gained `status()`, `start()` and `close()`. `start-server.ts` starts it after `listen` and closes the watcher before the chat services and the database, so no index write meets a closed database.

### Watcher mechanism: `node:fs.watch`, no dependency

Node 24.21 supports `recursive: true` on macOS, Windows and Linux (Linux since Node 20, implemented with per-directory inotify watches inside Node). Roughly 100 lines handle the quirks, so chokidar (a dependency, now zero-dependency but still a maintained third-party package, with its own platform fallbacks) is not justified. The adapter treats events only as hints: it reports "this note may have changed" and the indexer reads the truth from disk, so duplicate, missing or mislabeled events cannot corrupt the index.

Observed on this macOS machine (FSEvents, probed with a throwaway script, recursive watch on a temp directory):

| Action                                             | Events observed                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------- |
| Create a note                                      | `rename "a.md"` (not `change`), plus a `change` on the parent folder name |
| Edit a note in place                               | `rename "a.md"` (again `rename`, not `change`)                            |
| Atomic save (write `a.md.tmp`, rename over `a.md`) | `rename "a.md.tmp"`, `rename "a.md"`, a second `rename "a.md"`            |
| Move a note into a subfolder                       | `rename "a.md"` and `rename "sub/b.md"`                                   |
| Rename a folder                                    | `rename "sub"` and `rename "sub2"` only: NO events for the notes inside   |
| Delete a note                                      | `rename "sub2/b.md"`                                                      |
| Note with a decomposed (NFD) name                  | reported as `Mädchen.md` (the adapter NFC-normalizes anyway)              |
| `.DS_Store`, `.Note.md.icloud`                     | reported as `rename`, so they must be filtered by name                    |

Consequences: event type (`change` or `rename`) carries no information on macOS and is ignored. Events repeat. A folder move gives no events for its notes, so a non-note event that is, or may be, a directory (or whose target is already gone) requests a full catch-up scan. A missing filename requests a scan.

Filtered by name, before any disk access: names ending in `.tmp`, `~` or `.icloud`, containing `.sync-conflict-` or `(conflicted copy`, starting with `.#` or `~$`, and everything that is not `.md`. The names come from the usual conventions (Syncthing `.sync-conflict-`, Dropbox `(conflicted copy)`, iCloud `.<name>.icloud` placeholders, editor lock and backup files). Only the iCloud placeholder name pattern was reproduced by hand here; real iCloud, Dropbox and Syncthing behavior was NOT observed. Such a file is not lost: a note that matches a filter is still listed by the full scan, which is the only authority on what the vault contains. A sync-conflict copy is a normal `.md` note to the scan.

### Debounce, coalescing, bounds

- Per path, one timer: every event restarts a quiet period (`quietMs`, default 750 ms), bounded by `maxDelayMs` (10 s) after the first event, so a constantly written note still gets indexed. Then one `indexNote(path)`.
- A rename is two events (old path, new path), each becoming one `indexNote`. The indexer already turns a vanished or newly excluded file into a removal (`not_found`, `not_readable`), so "deleted between event and read" is a normal outcome, not an error. A half-written note is indexed as it is and re-indexed when the next event arrives. A change event that arrives while the same note is being indexed starts a new timer, so no event is lost. The hash check makes a redundant index call cheap.
- At most 500 distinct pending paths (`maxPending`). Beyond that the queue is dropped and ONE full scan is requested instead, so memory does not grow with a mass change (a git checkout, a sync of thousands of files). While a scan is waiting to start, single-note events are not queued because the scan will see them. While a scan runs, a request sets a flag and one more scan follows.
- Defaults are in `packages/memory` and overridable for tests through `watchTimings`. They are not user-facing config: nothing measured asks for it yet.

### Startup catch-up scan

- After the watch is on (so a change between the two is seen by one of them), the service runs `rebuildAll()` without force. This compares content hashes (and the `INDEX_VERSION`) against the index: new notes are added, edited ones re-indexed, deleted ones removed, unchanged ones only touched. It keeps every refusal from ADR-0030: an empty listing while the index has rows (`vault_empty_refused`), a vault root that vanished (`vault_unavailable`) and a partly unreadable vault (`skippedDeletion`) never purge. The watcher itself never deletes anything except through `indexNote` on a path whose file is gone or excluded.
- mtime-first skipping was NOT added. It would save one file read per note (the benchmark in ADR-0030 shows the all-unchanged run of 5,000 notes takes about 1.5 s), but a hash is the only reliable detector (sync tools and `touch` change mtime without content, and some restore an old mtime with new content). Correctness over speed, until a measured need.
- The scan result and any error are recorded as the last run (`trigger`: `startup`, `watcher` or `manual`).
- With the watcher disabled the startup scan still runs once, so a restart never serves a stale index.

### Concurrency

One promise queue (`serializeIndexer`) wraps the indexer: `indexNote`, `rebuildAll` and `purgeRemoved` run one at a time, in call order, and a failure never blocks the next call. The manual reindex, the startup scan and the watcher all go through it. The `already_running` single-flight for manual reindex stays (a second manual request does not queue another full run). The cost: a manual reindex waits behind a running scan and vice versa, and single-note updates wait behind a long scan. For a personal vault that is acceptable and removes any chance of two writers replacing the same note's chunks.

### Failure handling

- The watcher never throws to its caller. A failed `indexNote` reports `index_failed`, a failed scan `scan_failed`, and the watcher goes on.
- A source failure (an `error` event on the watch, or a start failure such as `EMFILE`/`ENOSPC`) sets the state `degraded`, closes the source, and restarts it with capped exponential backoff (1 s, 2 s, 4 s ... capped at 5 min). Every restart attempt, successful or not, is followed by a full scan. That scan is the repair, and also the fallback: when the watch can never start (inotify limits, network mount), the index is still refreshed on each backoff tick, at most every 5 minutes. After a successful restart the state is `running` again.
- Events of a source that was already replaced are dropped (a generation counter).
- `close()` stops all timers, closes the `FSWatcher` and waits for work in flight. The watch is `persistent: false` and timers are unref'd, so a leaked handle cannot keep the process or a test alive. Tests assert no timers remain.
- Logs carry a fixed code only (`vault watcher problem`, `errorCode`), never a path, a note name or an OS message.

### Config

`OBSIDIAN_WATCH=true|false`, default `true`, validated with Zod beside the other Obsidian variables, `.env.example` placeholder, `config.obsidian.watch`. It has an effect only when `OBSIDIAN_VAULT_PATH` is set. `false` means no watcher; manual reindex and the one startup scan keep working.

### Status endpoint

`GET /api/v1/memory/status` (loopback Host and Origin policy as the other memory routes, strict empty query): 200

```json
{
  "watcher": "running",
  "notes": { "indexed": 12, "failed": 0 },
  "chunks": 40,
  "lastRun": {
    "finishedAt": "...",
    "trigger": "startup",
    "outcome": "completed",
    "indexed": 12,
    "unchanged": 0,
    "removed": 0,
    "failed": 0,
    "skippedDeletion": false
  },
  "recentErrors": [{ "code": "watch_failed", "at": "..." }]
}
```

`watcher` is `disabled` (switched off, or not started), `running` or `degraded`. `lastRun` is null until a run finished and, for a failed run, holds `outcome: "failed"` and an `errorCode`. `recentErrors` keeps the latest 5 fixed codes with times, in memory only (they reset on restart). No path, title or note content appears anywhere: the response has no per-note data at all, so there is nothing to leak. 503 `memory_disabled` without a vault. The DTO is a strict Zod schema in `@anton/shared`, `getMemoryStatus` is on the api-client, and a test pins the shared error-code list to the one in `packages/memory`. `NoteIndexStore` got a `stats()` method (counts only).

### Hardening (review round)

- Scan rate limit: a watcher-triggered full scan runs at most once per 30 s (the first is immediate). Requests inside the window, and requests while a scan runs, collapse into ONE trailing scan that still waits out the interval. A restart repair scan obeys the same limit.
- The adapter does no disk access for a non-note event while a rescan request is less than 1 s old, and no more than 8 `stat` calls run at once (beyond that it asks for a rescan). Vanished non-note names only count as a possible folder when they have no file extension and are not numeric (vim `4913`); `.swp`, `.swx`, `.sb-*`, `.~lock.*`, `.goutputstream*`, `.tmp-*` are filtered by name. A path that is a directory, also one named `dir.md`, always requests a scan and is never given to the indexer.
- While a scan is waiting or running no per-note work is queued (one trailing scan covers it). The serialized queue shares a waiting `indexNote` for the same path and refuses more than 1000 waiting notes (`IndexQueueFullError`, the watcher then asks for a scan).
- A note re-indexed because of the maximum delay is not re-indexed again for 30 s (cool-down), so a constantly changing file costs one index per 30 s.
- Backoff only starts over after the watch stayed up 60 s. A watch that dies at once keeps growing its delay to the cap.
- Safety net: while `running`, a scan is requested every 10 minutes (subject to the minimum interval), because a dead watch can go silent without an error event.
- `close()` aborts a running scan (it stops between notes and skips its deletion pass), waits at most 5 s, closes a watch whose start finished after the close, and arms no timer afterwards. `MemoryService.start()` after `close()` is a no-op. Shutdown and failed start run each step (memory, chat services, database) separately so one throwing step cannot skip the others.
- Data-loss guards: a run whose deletion pass would remove more than half of the indexed notes (and at least 20) skips it and reports `skippedDeletion` (no distinct code), unless forced (`?force=true`). A watcher-triggered `indexNote` does not remove a note that reads as `not_found`/`not_readable`: it leaves the row and checks once more after 2 s, which removes it only if the read still fails (an atomic save caught between temp file and rename).
- The port types are function-typed properties in both packages, and `apps/server/src/memory/port-contract.test.ts` asserts exact type equality of the listener, the source and the error-code union. A deliberate drift (changing a parameter type in the adapter) was checked to fail `tsc`, then reverted.
- `OBSIDIAN_WATCH` accepts `true`, `false`, `1`, `0` in any case, blank means default; anything else is refused with a fixed message.
- Recursive `fs.watch` also watches `.obsidian/` and `.trash/` (the policy filters events, not the watch) and every directory counts against inotify limits on Linux. Not verifiable here: Linux behavior stays unverified. Not fixed: a per-directory watch with exclusions would be the fix if the limit bites, and chokidar is the fallback.

## Alternatives

- chokidar: rejected for now. `fs.watch` recursive is sufficient on the Node version we pin, and a hash-based scan is the repair for anything events miss, which is what a library would also need. Revisit if Linux testing shows a real gap (for example missed events on a network mount, which no library fixes either).
- Polling only: simplest and robust, but indexing lags by the poll interval and rescans the whole vault each time. Kept as the degraded fallback instead.
- Putting the port in `domain` or the adapter in `memory`: `memory` cannot read files or import the vault policy. The port stays with its consumer, the adapter with the policy.
- Locking inside `Indexer`: a queue wrapper keeps the indexer unchanged and is easy to test.
- mtime-first catch-up: see above.
- A user-facing config for debounce times: not needed yet.

## Consequences

- Edits become searchable about a second after the last write (quiet period plus indexing). Not measured against a real Obsidian: the "edit a note in Obsidian while the server runs" check is a pending user item in `docs/live-checks.md`.
- On macOS the adapter depends on FSEvents semantics seen above. On Linux, Node creates one inotify watch per directory: a large vault can hit `fs.inotify.max_user_watches`, which degrades the watcher (status `degraded`, code `watch_limit`) instead of crashing. Unverified on Linux. Network mounts and some sync folders deliver no events: use `OBSIDIAN_WATCH=false` plus manual reindex there.
- A moved folder or a mass change costs a full scan (about 1.5 s for 5,000 unchanged notes on the dev Mac).
- Status errors are in memory only. A restart clears them.
- Writes inside `Anton/` by Anton itself (P4-06) will also raise events and be re-indexed: intended.
- Open: real Obsidian save behavior (it may write the file in place, in two steps, or via a temp file) and real sync tools were only simulated.
