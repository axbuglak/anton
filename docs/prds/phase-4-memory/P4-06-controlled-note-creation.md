# P4-06 — Controlled note creation

**Phase:** 4 · **Depends on:** P4-05 · **Size:** M

## Goal
Let Anton create new notes, but only in configured folders and without ever overwriting existing files.

## Scope
- `obsidian.create` (folder, title, body, optional tags). Medium risk, permission `files.write`.
- Writes only under the writable allowlist. The path is built from a sanitized title, with a collision policy: a numeric suffix, never overwrite.
- Frontmatter added by Anton: `created_by: anton`, `created_at`, optional `source_conversation`.
- Atomic write (temp file plus rename). The new note is indexed right away.
- Until P5 exists, the default policy requires confirmation. The tool is registered `enabled: false` unless the writable allowlist is configured.

## Out of scope
Updating or deleting existing notes. A later PRD may add `obsidian.append` under an explicit policy.

## Design
- Writes go through `VaultFs.createFile`, which re-checks the path rules. The tool never touches `fs` directly.
- A note created by Anton is marked, so the index and UI can tell it apart from user-authored notes.

## Tasks
- [x] Implement `createFile` and the tool.
- [x] Tests: collision gives a suffix, traversal rejected, outside the allowlist rejected, a crash between write and rename leaves no partial note, filename sanitization (slashes, dots, long titles, unicode).
- [x] Mark the tool for approval in P5-01 (a recorded TODO until then, see "Inherited from P4-06" in the P5-01 PRD).

## Acceptance criteria
- An existing file is never overwritten.
- Writes outside writable folders fail.
- The created note is searchable immediately.

## Status
Done (ADR-0033), verified on generated vaults and the fake provider only. The tool is built, registered only with `OBSIDIAN_WRITE_ENABLED=true` and `OBSIDIAN_WRITABLE_FOLDERS`, and **cannot run in production until P5-01**: the policy stub denies medium risk and `files.write` is not granted. Tests use a test-only allow gate. The verification below is a pending user item (`docs/live-checks.md`) and needs P5.

## Verification
Ask Anton to save a note, check the file in Obsidian, ask it to create the same title again, and confirm that a second file appears.

Spec refs: FR-005, §7.5, §9.4, §15 Phase 4.

## Inherited from P4-01
`canWrite` in `integrations/obsidian` is lexical only. This PRD must `realpath` the parent directory, require it to be inside `<realRoot>/Anton` (exact case), and create files with `O_NOFOLLOW|O_EXCL`, refusing symlink and hardlink targets (nlink 1). `canWrite` already denies `.obsidian` and `.trash` segments below `Anton/`.
