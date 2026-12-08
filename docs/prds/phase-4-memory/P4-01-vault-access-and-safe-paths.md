# P4-01 — Vault access and safe paths

**Phase:** 4 · **Depends on:** P3-07 · **Size:** M · **Needs from user at setup:** only the vault path, set as `OBSIDIAN_VAULT_PATH`

## Goal
A read-only, path-safe filesystem adapter for the Obsidian vault. Everything else in Phase 4 builds on it.

## Scope
- `integrations/obsidian`: `VaultFs` interface and a local implementation: list notes, read note, stat.
- Config: `OBSIDIAN_VAULT_PATH`, readable folders, writable folders.
- **Decided default policy** (the user delegated this choice; see the ADR to be written in this PRD):
  - Readable: the whole vault, minus `.obsidian/`, `.trash/`, and any folder listed in `OBSIDIAN_EXCLUDE` (suggest the user adds private folders such as finance or health).
  - Writable: only one folder, `Anton/`, created inside the vault. Anton never edits or deletes notes the user wrote. Notes it creates live there and are marked `created_by: anton`.
  - Why: reading is low-risk and makes search useful. Writing is confined so a mistake or an injection can only add a file in one place the user can review or delete.
- Safe path resolution (spec §7.5): resolve against the vault root, reject `..` traversal, absolute paths and null bytes, and reject symlinks that escape the vault (check the real path).
- Ignore `.obsidian/`, `.trash/` and non-Markdown files by default. Size cap per note read.

## Out of scope
Parsing, indexing, writing (P4-02+).

## Design
- One function, `resolveVaultPath(root, relative)`, is the only place paths are built. Every filesystem call goes through it.
- The vault is a real user directory. Tests use a generated temp vault, never the real one. The real vault is never committed.

## Tasks
- [x] Write the ADR for the default policy above (ADR-0028). Asking the user for the vault path and private folders is still pending (`docs/live-checks.md`).
- [x] Implement `resolveVaultPath` and `VaultFs`.
- [x] Security tests (generated temp vaults only): `../`, encoded traversal, absolute path, symlink out, symlink within the vault (allowed), non-readable folder, oversized file, unicode normalization.
- [x] Startup check that the vault path exists and is a directory, with a clear error (`createLocalVaultFs` throws `vault_unavailable`; the server does not call it until P4-05).
- [ ] Verification on the real vault: pending, needs the user (`docs/live-checks.md`).

## Acceptance criteria
- All traversal and escape attempts are rejected with a typed error.
- Only allowlisted folders are readable.
- No vault content appears in logs.

## Verification
Run the tests, then list the real vault through a throwaway script and confirm that only allowed folders appear.

Spec refs: FR-005, §7.5, §9.2, §15 Phase 4.
