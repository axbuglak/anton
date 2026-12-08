# ADR-0028: Vault access and safe paths

- Status: Accepted
- Date: 2026-12-08

## Context

Phase 4 builds memory on the user's Obsidian vault, a real directory full of private notes. A path that escapes it, a folder the user wanted private, or a note that is read in full would break the security rules in `CLAUDE.md` and spec 7.5. P4-01 is the read-only filesystem layer every later PRD (parsing, index, tools, note creation) uses. The folder policy was delegated to the assistant (OKF decision "Obsidian vault access policy").

Not known: the real vault path, its size, its folder names, and how the real vault behaves on the Mac (case-insensitive APFS, NFD file names, iCloud symlinks). None was touched: everything is verified on generated temp vaults.

## Decision

- New package `integrations/obsidian` (`@anton/integration-obsidian`), Node built-ins only, no new dependency. It imports nothing from the workspace. The server will wire it (P4-05); nothing is wired yet.
- Interface `VaultFs`: `listNotes()`, `statNote(path)`, `readNote(path)`. Read-only. Paths are vault-relative, `/` separated and NFC in results. Implementation `createLocalVaultFs({ rootPath, excludedFolders, maxNoteBytes })`.
- One entry for paths, `resolveVaultPath(realRoot, input, policy)`:
  1. Lexical parse: reject NUL, backslash, a leading `/` or drive letter, `..` anywhere, and percent-encoded separators, NUL or `..` (nothing decodes a path, but a later decoding layer must not become a bypass). `.` and empty segments are dropped.
  2. Read policy on the caller's spelling.
  3. `realpath`, then require the real path to be inside the real vault root (compared by `path.relative`, not by string prefix).
  4. Read policy again on the real location, so a symlink or another spelling that lands in an excluded folder is refused.
- Read policy: everything except `.obsidian/`, `.trash/` and `OBSIDIAN_EXCLUDE` folders. Matching is on whole segments, compared after NFC and lower-casing, so `finance/`, `FINANCE/` and an NFD spelling of an excluded folder are all excluded. Over-matching on a case-sensitive filesystem only hides more, which is the safe direction. Only `.md` files (any case) are notes, checked on both the name and the real target name, so a `.md` link to another file type is refused.
- Write policy is only a pure, LEXICAL check here, `canWrite(segments)`: a file strictly inside a folder named exactly `Anton` (NFC, case-sensitive: a folder `anton` or `Anton2` does not count), and never below a `.obsidian` or `.trash` segment (so `Anton/.obsidian/x.md` is refused). No write operation exists until P4-06. P4-06 MUST NOT rely on `canWrite` alone: it must `realpath` the parent directory, require it to be inside `<realRoot>/Anton` (exact case), and create the file with `O_NOFOLLOW|O_EXCL`, refusing symlink and hardlink targets (nlink 1).
- Size cap per note read, default 1 MiB (`maxNoteBytes`): checked on `stat`, and again while reading in a loop until EOF or `cap + 1` bytes, so a file that grows between the two is still caught. Vaults get synced, so the read also opens with `O_NONBLOCK` (a FIFO swapped in cannot hang), then requires the opened handle to be a regular file with the same `ino` and `dev` as the earlier stat. Listing never reads bodies and stops at 100 000 notes (`too_many_notes`). The walk never follows directory symlinks (every real folder is listed under its own real path, so a link sorted before its target hides nothing and link loops cannot happen); file symlinks count only when the real target stays in the vault, passes the policy and is a note. A folder nested deeper than 32 fails the listing with `too_deep` instead of being silently cut off. A folder that disappears or cannot be read (ENOENT, EACCES) mid-walk is skipped, any other filesystem error is `io_error`.
- Typed errors: `VaultError` with a code (`invalid_path`, `path_escapes_vault`, `not_readable`, `not_writable`, `not_a_note`, `not_found`, `too_large`, `too_many_notes`, `too_deep`, `vault_unavailable`, `io_error`) and a fixed message. No path, folder name, OS error text or note body ever goes into an error. A policy denial is reported before existence is checked, so an excluded folder does not reveal what is in it.
- Startup check: `createLocalVaultFs` resolves the root once and throws `vault_unavailable` if it is missing or not a directory. The root's real path is fixed at that moment.
- Config (Zod, in `loadConfig`): `OBSIDIAN_VAULT_PATH` (optional, absolute, no NUL; unset disables the integration and nothing else changes) and `OBSIDIAN_EXCLUDE` (comma-separated vault-relative folders, at most 50, each parsed by the same `parseRelativePath` the runtime uses). Config messages are fixed text and never echo the value. Result: `config.obsidian = { vaultPath | undefined, excludedFolders }`. "Readable and writable folders" are the fixed policy above plus `OBSIDIAN_EXCLUDE`: there is no setting to widen writes.
- Test aliases: `@anton/integration-<name>` maps to `integrations/<name>/src/index.ts` in `vitest.config.ts` (`workspaceSourceAliases`, a list).

## Alternatives

- Allowlist of readable folders: rejected, the user wants the whole vault searchable, and an allowlist would hide new folders until configured. A deny list with always-on exclusions is simpler.
- Check only the final real path: rejected, a deny check on the caller's spelling gives a precise error and avoids touching the disk for an excluded folder.
- Open with `O_NOFOLLOW` to close the check-then-read gap fully: not done, reads use the identity (`ino`, `dev`) and regular-file check instead, which covers a swap by a sync client. A swap between realpath and open to another regular file of the same inode is not possible.
- A library such as `path-is-inside` or `sanitize-filename`: rejected, a few lines of `node:path` cover it and a dependency would hide the rules.
- Lower-casing only on macOS: rejected, platform-dependent behavior is harder to test and the vault may be on a case-insensitive volume on Linux too.

## Consequences

- The exclusion list is spelling-based: it matches the path as written and the real path after symlinks resolve, but excluding a symlinked folder does not exclude its real target when that target is reached by its own name.
- A note whose name contains `%2f`, `%5c`, `%00` (any case), a backslash or a NUL is unreadable by design.
- Hardlinks are not detected: a second name for a file in an excluded folder is readable under that name.
- The configuration is validated, but nothing calls `createLocalVaultFs` until P4-05, so the startup check is not exercised by the server yet.

- Case-insensitive matching means a folder `finance` that the user did not exclude is also hidden when `Finance` is excluded. Intended.
- Names that differ only by case or normalization inside one folder are treated as the same for the deny list, but read as the filesystem sees them.
- Obsidian notes with unusual extensions (`.canvas`, attachments) are not listed. Later PRDs may extend `NOTE_EXTENSION` handling.
- Not verified: the real vault, an iCloud-synced vault (files may be placeholders), and non-UTF-8 note text (decoded as UTF-8). The user's vault path is a pending item (`docs/live-checks.md`).
- P4-02 to P4-06 build on `VaultFs`. P4-06 must use `canWrite` and create files exclusively (never overwrite).
