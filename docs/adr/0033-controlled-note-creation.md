# ADR-0033: Controlled note creation

- Status: Accepted
- Date: 2026-12-09

## Context

P4-06 is the first code that writes into the user's Obsidian vault. The rules that must hold (`CLAUDE.md`, ADR-0028): write only inside `Anton/`, never edit or delete user notes, never overwrite, no path, note text or key in logs or audit rows, the model proposes and the application decides, every call goes through the one tool pipeline (ADR-0022).

ADR-0028 left three things to this PRD: `canWrite` is lexical only, so the write path must `realpath` the parent, require it inside `<realRoot>/Anton` with exact case, and create files exclusively with `O_NOFOLLOW`, refusing symlink and hardlink targets.

The PRD also says "until P5 exists, the default policy requires confirmation; the tool is registered `enabled: false` unless the writable allowlist is configured". That conflicts with the code: the policy stub (ADR-0022) allows `low` risk only, no approval record or UI exists (P5-02, P5-04), and `obsidian.create` is `medium`. A medium tool therefore cannot execute through the pipeline today, and inventing an approval mechanism here would be a second, unreviewed security model.

Not known: how the real vault behaves (APFS case folding and NFD names, iCloud or Obsidian Sync touching files mid-write), and whether the real model uses the tool sensibly. Everything is verified on generated temp vaults and the fake provider.

## Decision

### The policy conflict: option (a), built but unable to run

- `obsidian.create` is fully built and tested through the real pipeline, risk `medium`, permission `files.write`.
- It is **registered only when a vault opened AND `OBSIDIAN_WRITE_ENABLED=true` AND `OBSIDIAN_WRITABLE_FOLDERS` is non-empty.** All three are off by default. Without them `createNote` does not exist on the memory service, the vault is opened without any writable folder (`createFile` throws `not_writable` for everything), and the tool is absent from the registry.
- `files.write` is **not** in the server's blanket grant (`registerVaultToolsAndGrants` still returns exactly `{memory.read}`, tested). A run without the grant is not even offered the tool (discovery filters on granted permissions), and the pipeline's permission step denies it if the model names it anyway.
- The default policy gate still denies medium risk (`risk_not_allowed`). Nothing in production changes that. So even with the tool registered and the switches on, **a production install cannot execute `obsidian.create` until P5-01 lands**, which will turn it into `require_approval` and grant `files.write` per approved call. This is a recorded TODO in `docs/prds/phase-5-policy/P5-01-permission-and-risk-policy.md` ("Inherited from P4-06").
- To prove the write path, tests run the real pipeline, SQLite, index and a generated vault with a **test-only** policy gate that allows every call and a test-only grant. That gate lives in the test file and is not exported.

### Why not an interim policy flag (option b)

A flag that lets medium-risk `files.write` run unattended would have to be a second policy decision point beside the P5-01 engine, would be easy to leave on, and the acceptance criteria are fully testable without it. The cost of (a) is that the user cannot try the feature end to end before P5. That is accepted: a write path that is wrong would damage the user's real vault, and "built, tested, unreachable" is the safer state.

### How to turn writes on (after P5-01 exists)

1. Set `OBSIDIAN_VAULT_PATH`.
2. Set `OBSIDIAN_WRITABLE_FOLDERS=Anton/Inbox` (comma-separated, each at or below `Anton/`, exact spelling, at most 10).
3. Set `OBSIDIAN_WRITE_ENABLED=true`. Restart.
4. In P5 policy config, allow `obsidian.create` with approval. Until then the call is denied and the model is told the tool failed.

### Write path (`VaultFs.createFile`, `integrations/obsidian/src/create-file.ts`)

Every call re-checks everything, nothing is trusted from the tool:

1. Lexical: the same `parseRelativePath` as reads (no NUL, backslash, absolute, drive letter, `..`, encoded separators or traversal). Folder segments must survive the name sanitizer unchanged (no hidden folder, no trailing dot, no reserved name, NFC). At most 8 folder levels.
2. Policy: the folder must be at or below one allowlist entry (entries are parsed at startup by `parseWritableFolder`: first segment exactly `Anton`, never `.obsidian` or `.trash`), and `canWrite` must accept the file path (exact `Anton`, so `anton`, `ANTON`, `Anton2` fail).
3. Limits before any disk access: text at most 128 KiB in UTF-8 bytes (`too_large`), path at most 512 characters and 900 bytes absolute including the longest suffix, file name stem at most 120 bytes so the name with ` 500.md` stays under 255 bytes.
4. Folder walk, one segment at a time from the real root: `lstat` each segment, create a missing one with `mkdir` (plain, non-recursive, so each level is checked), refuse anything that is not a real directory (a symlink, a file), require the stored spelling to match exactly (a directory listing, so a case-insensitive filesystem answering `Anton` for `anton` is refused), and finally `realpath` the folder, which must equal the walked path and lie inside `<realRoot>/Anton`.
5. Temp file in the same folder: name `.anton-create-<24 hex random>.tmp` (hidden and `.tmp`, so the watcher and the note listing ignore it), opened `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`, default open mode `0666` (the process umask decides who can read the note, like any file Obsidian makes, so a container or another user is not locked out; the `O_EXCL`/`O_NOFOLLOW` protections do not depend on the mode), opened handle must be a regular file with `nlink` 1, written, `fsync`ed.
6. Publish with **`link(temp, final)`**, then `unlink(temp)`. `link` fails with `EEXIST` when the final name exists in any form (file, directory, symlink, dangling symlink, FIFO, hardlink, a case-variant on a case-insensitive disk) without opening or touching it, so the final name is claimed atomically and an existing entry survives byte-identical. `rename` is not used: it overwrites on POSIX. `O_EXCL` on the final name was rejected because the file would be visible and partial while being written, and a crash would leave a truncated note at the final name. With link, the final name only ever appears complete.
7. After linking, the folder is re-verified (`realpath` still equal and inside `Anton`) and the new name must be a regular file with the temp's `ino` and `dev`; otherwise the call fails closed. On failure our own link is removed ONLY when a fresh `lstat` shows the same `ino`/`dev` as our temp and `nlink >= 2`; any other file at that name (for example one a sync client swapped in) is left untouched. That narrows, but cannot fully close, a swap of a folder for a symlink between step 4 and 6 (no `linkat` with a directory fd in Node). The write itself goes to the temp file opened by exact path in a checked folder, so a swap can at worst place Anton's own new complete file where the swapped link points, and the re-check removes it again. Residual risk is stated below.
8. Folder `fsync` after publishing, best effort. The temp is always unlinked in `finally`.

- Errors are `VaultError` with fixed messages and no path. Anything not a `VaultError` becomes `io_error`. New code `name_unavailable` when 500 candidate names are taken.

### Title sanitization and collisions

`sanitizeNoteStem(title)`: NFC, control characters to space, format characters (bidi controls, zero width, BOM), lone surrogates and private use removed, `\ / : * ? " < > | # ^ [ ] %` replaced by `-` (Windows-illegal and Obsidian link characters, and `%` so no name ever contains an encoded separator, which the read parser refuses), whitespace collapsed, leading dots and spaces removed (no hidden files, no `..`), capped at 120 UTF-8 bytes by whole code points, trailing dots and spaces removed (Windows), Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`, also with an extension) get `_` appended, empty becomes `Untitled`. It is idempotent. The extension is always `.md`.

Collision: candidates are `Name.md`, `Name 2.md`, `Name 3.md`, ... up to 500, each claimed by the exclusive `link`. Names already present in the folder listing are skipped case-insensitively and NFC-folded (`note.md` collides with `Note.md`, as on macOS). `EEXIST` from the race moves to the next suffix. 100 concurrent creates of one title give 100 distinct files (tested).

### Content and frontmatter

`buildNoteContent` writes a fixed block: `created_by: anton`, `created_at: "<UTC ISO>"`, optional `source_conversation: "<id>"` (only when it matches the prefixed-id pattern) and optional `tags: [...]`, then the closing `---`, a blank line, `# <title>` and the body. Every value in the block is machine-checked (tags against `^[letters digits _ / -]+$` with a letter, at most 50 characters, at most 10 tags; the timestamp against the ISO pattern) and double-quoted with `JSON.stringify`. **No free text from the model enters the block.** The title and body appear only after the closing `---`, as plain Markdown, so `---`, newlines, `key: value`, anchors and tags in them cannot add or change a key (tested against the project's own frontmatter parser). Body: CRLF normalized, control characters removed (tab and newline kept), lone surrogates replaced, at most 50 000 characters in the tool schema and 128 KiB in the vault. The body is untrusted model-authored content: it can contain links or prompt-injection text for a later reader, which stays subject to the read-side framing (ADR-0032). The heading uses the title with control characters and line breaks collapsed, at most 200 characters.

### Tool and index

- `obsidian.create` takes `folder`, `title`, `body`, optional `tags` in a strict Zod schema. It never touches `fs`: it builds the text and calls `createNote` on the memory service. Result: `{status:"ok", path (vault-relative), suffixAdded, indexed}`, or a fixed error result (`invalid_folder`, `folder_not_allowed`, `too_large`, `no_free_name`, `unavailable`). A refused folder is reported the same for every reason (outside, symlink, hidden) so the model cannot probe the vault layout. Unexpected errors still throw and the pipeline turns them into a generic failure.
- `MemoryService.createNote` calls `createFile`, then `indexer.indexNote(path, {keepIfGone: true})` on the **serialized** indexer, so the note is searchable at once. The watcher will report the same path: the serialized indexer shares a waiting call for the same path and the content hash makes a second index a no-op `unchanged` (tested with a real watcher, no duplicates). If indexing fails, the note still exists and `indexed` is false; the next scan picks it up.
- The "created by Anton" marker is the `created_by: anton` frontmatter line in the note itself, which the vault (the source of truth) keeps through any reindex and `obsidian.read` returns. **No index column was added**: an additive migration plus store, search-service and tool changes is not cheap, nothing consumes it before the UI, and the index is derived. Search hits do not carry the flag yet; a UI PRD can add it from the same frontmatter.
- Audit and logs: `tool_executions` holds the argument hash and sizes only (tested: no title, body, tag or path in rows, events or logs). The memory service logs nothing about creation.
- Config (`loadConfig`, Zod, fixed messages that never echo a value): `OBSIDIAN_WRITE_ENABLED` (default false), `OBSIDIAN_WRITABLE_FOLDERS` (default empty). A bad entry fails startup.

### Hardening added after review

- **Plugin triggers:** `<%`/`%>` (Templater) are broken to `<\%`/`%\>`, fence info strings `dataview`, `dataviewjs` and `templater*` get a `_disabled` suffix, and inline `` `= `` / `` `$= `` queries are broken up, in title and body. User-setting hazard: if the user enables "trigger Templater on new file creation" or runs Dataview JS, any model-authored text in a new note is a code path, so keep those settings off for `Anton/`; this neutralizing is best effort, not a sandbox.
- **Limits:** at most 5 creates per run (`create_limit_reached`, an in-memory counter keyed by run id in the tool, oldest runs forgotten past 200) and at most 2 NEW folder levels below an allowlisted folder (a deeper folder is `not_writable`), so a model cannot build an unbounded tree.
- **Watcher-ignored names:** the one pattern list is in `integrations/obsidian/src/ignored-names.ts`, used by the watcher and by `sanitizeNoteStem` (matches become `-`), so a created note is never indexed once and dropped by a later scan.
- **Normalization:** the sanitizer normalizes to NFC again after stripping invisible characters and loops to a fixed point, so it is idempotent and always NFC; the Windows-reserved marker goes right after the reserved part (`con.txt` becomes `con_.txt`).
- **Housekeeping:** before a create, stale `.anton-create-<24 hex>.tmp` files in that folder are removed: hard-linked to a note in the folder and older than 5 minutes, or alone and older than 1 hour. Nothing else is touched.
- **Suffix search:** after each `EEXIST` the folder is listed again, so names taken by concurrent creators are skipped in one step instead of one failed `link` each.
- **Errors:** a bad tag or timestamp is `invalid_content` (not a path error). `too_large` says 128 KiB of UTF-8 bytes; multi-byte text reaches it before the 50,000-character schema cap. `createNote` refuses after `close()`. `OBSIDIAN_WRITE_ENABLED=true` without folders logs one warning with a fixed code.
- **Documented limits:** filesystems without hard links (exFAT, some SMB/FUSE) fail closed with `io_error` and have no fallback. APFS/NFD/iCloud/Obsidian Sync interaction with the temp file is unverified (pending user check in `docs/live-checks.md`).

## Alternatives

- Approval stub inside this PRD: rejected, it duplicates P5.
- Interim flag allowing medium risk: rejected above.
- `O_EXCL` on the final name, `rename` into place, or `copyFile` with `COPYFILE_EXCL`: rejected, see the publish step.
- `fs.mkdir({recursive:true})` for the folder: rejected, it follows symlinked components and cannot re-check each level.
- A YAML library to emit frontmatter: rejected, the block is five fixed keys of checked values.
- Index column for `created_by`: deferred, see above.
- Refusing existing symlinked folders in `Anton/` that the user made on purpose: kept as refusal. A user who links a folder inside `Anton/` to another location gets `folder_not_allowed`.

## Consequences

- The feature exists, is tested and cannot run in production before P5-01, by design.
- Residual race, stated plainly: POSIX has no unlink-by-inode, so a swap between the last `lstat` and the `unlink` of our own link cannot be excluded. In the folder-swapped-for-a-symlink race, a complete Anton-authored file may briefly EXIST OUTSIDE `Anton/` (in the link target) until the post-check removes it, and if that removal is skipped because the identity check fails, it stays there. Between the folder check and `link`, a process with write access to the vault could swap a directory for a symlink. The tool then at worst creates one complete note file (Anton's own text, a new name, never over an existing file because `link` refuses) in the link target, and the post-check removes it again. Fully closing it needs `openat`/`linkat` with a directory file descriptor, which Node does not expose.
- `link()` needs a filesystem with hard links. Vaults on exFAT/FAT or some network mounts fail with `io_error` and nothing is written; no fallback to a weaker publish exists.
- Filenames differ from titles (sanitized, suffixed). The note keeps the original title (cleaned) as its `# heading`.
- A hardlink with `nlink > 1` that a user created at a final name is treated as taken. A pre-existing hardlinked user file inside `Anton/` is never written to, because Anton never opens an existing name.
- Case-insensitive collision awareness uses a lower-casing fold, which also folds names that a case-sensitive filesystem treats as different: the effect is an extra suffix, never an overwrite.
- iCloud or Obsidian Sync may pick up the temp name briefly. It is hidden, ends in `.tmp` and is removed within milliseconds. Not verified against a real synced vault.
- Not verified: the real vault, APFS behavior on this Mac beyond the generated test vault on the CI filesystem, the real gateway calling the tool.
