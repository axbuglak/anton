# ADR-0061: Backup and restore with a manifest

- Status: Accepted
- Date: 2026-12-10

## Context

Spec 14.5 says a backup that was never restored is not verified. The database runs in WAL mode, so copying the file of a live database can give a torn or stale snapshot. The pre-migration backup (`backupDatabase` in `packages/database`, ADR-0012) already uses `VACUUM INTO` but is tied to the migration flow and keeps only a few files next to the database. `auth_sessions` holds SHA-256 hashes of live session tokens (ADR-0042).

## Decision

- **Code** in `apps/server/src/backup` (not a new package: it needs `loadConfig` and the app version, and only the CLIs call it). Entry points `pnpm backup` and `pnpm restore` (`src/cli/backup.ts`, `restore.ts`). `createBackup` and `restoreBackup` are plain functions with plain options and results, so a job handler (P7-02) or cron can call them. Both CLIs return exit code 1 and a single line `anton backup error: <code>` on failure, from a closed list (`BackupError`). No path, key, file name or row value is printed. The pre-migration helper is left as it is; this ADR reuses its technique (`VACUUM INTO` through `openDatabase`), not its file naming.
- **Database snapshot**: `VACUUM INTO` a temp file in a private staging folder, so writers keep working and the copy is one consistent snapshot. The copy then has its session tables cleared and is vacuumed again (so freed pages do not keep hashes), checked with `PRAGMA integrity_check`, and its schema version, migration checksums and per-table row counts are read from that same copy.
- **Auth sessions and push subscriptions are excluded**: `auth_sessions`, `auth_setup_token` and `push_subscriptions` are emptied in the backup. They hold hashes only, but a stolen backup would carry working credentials and a restored machine would silently accept old sessions. After a restore the owner pairs again with the new setup token, and each device registers for push again. Push subscriptions are cleared as a whole, not only through the cascade from sessions, because `push_subscriptions.session_id` is nullable (`localhost-dev` has no sessions, migration 0017) and a NULL-session row would survive; a restored machine must not push to the old machine's devices. The manifest records `includesAuthSessions: false`. The audit log is included (ids, hashes and codes only).
- **Contents**: `anton.sqlite`, `config.json` (an allowlist of non-secret `ANTON_*`, `IBM_GATEWAY_*` (no key or URL), `MEMORY_*`, `OBSIDIAN_*` variables, plus the text of the user's policy file), and the vault only with `--include-vault` (needs `OBSIDIAN_VAULT_PATH`; `.obsidian`, `.trash`, `OBSIDIAN_EXCLUDE` and symlinks are skipped). Never `.env`, API keys, `ANTON_REDACTION_LITERALS` (may hold secrets) or the backup key. An allowlist means a future secret variable is excluded by default. The FTS index tables are part of the database file but are derived; row counts skip FTS tables, and the index can be rebuilt with reindex. Uploads do not exist yet (no attachments feature): add them when it does.
- **Manifest** (`manifest.json`, Zod strict, written last, folder renamed into place afterwards, so a folder with a manifest is complete): format, UTC creation time, Anton and Node versions, schema version, migration versions and checksums, `encrypted`, `includesVault`, per-file sha256 and size, per-table row counts. No secrets, no absolute paths; file paths are relative with no `..`.
- **Restore** verifies before anything becomes visible, in a staging folder inside the target: manifest valid; schema version not newer than the code (`schema_newer_than_code`) and the migration checksums equal the code's (`schema_mismatch`); every file's size and sha256 (`checksum_mismatch`); decryption; `PRAGMA integrity_check`; row counts equal to the manifest; and `migrateDatabase` applies on the staged copy (so an older backup is upgraded, with its own pre-migration backup inside staging that is discarded). Only then are `anton.sqlite` and `config.restored.json` moved into place. The target must be empty or absent (`target_not_empty`), unless `--allow-non-empty`: then the existing `anton.sqlite*` files are moved to `pre-restore-<UTC>/`, never deleted. The vault restores only with `--vault-to`, into an empty directory. The config is written as `config.restored.json` for the owner to read; it is never applied automatically.
- **Retention**: pure `planRetention(entries, {keepDaily, keepWeekly})` keeps the newest backup of each of the last N days and last M ISO weeks (UTC, Monday start) that have a backup; `keepDaily >= 1` so the newest is always kept; an invalid policy throws instead of deleting. Defaults 7 and 4 (`--keep-daily`, `--keep-weekly`). `applyRetention` runs after a successful backup and touches only folders named `anton-backup-<UTC>` that hold a manifest.
- **Encryption** (optional, `--encrypt`): AES-256-GCM from `node:crypto`, no dependency. The key is 64 hex characters in `ANTON_BACKUP_KEY` and is never stored. Each file is encrypted separately (`iv | tag | ciphertext`, suffix `.enc`); checksums cover the stored bytes. The manifest stays readable. A wrong key and a tampered file both give `decrypt_failed`. Whole-file in memory: fine for a personal database, a streaming format is out of scope. Key rotation and key escrow are the owner's job.
- **Failure notification** is out of this PRD: P7-05 is not merged. A cron wrapper can mail on non-zero exit, and the job handler can raise the notification later. The runbook says so.

## Alternatives

- Raw file copy or `cp` of the `-wal` set: rejected, not consistent under writes.
- Include sessions flagged: rejected, no recovery value (pairing again is one token) and a credential risk.
- Blocklist for config: rejected, a new secret variable would leak by default.
- Reuse `backupDatabase` directly: it names files `before-NNNN`, prunes by count, and cannot clear sessions or write a manifest; sharing it would have changed the migration path.
- `tar` or zip of the folder: needs a dependency or a child process; a plain folder works with `rsync` and is easy to inspect.

## Consequences

- A backup needs the data directory readable and the database not locked for long: `VACUUM INTO` holds a read transaction while it copies; writers in WAL mode continue, and the WAL grows until it finishes.
- Restoring needs the same or a newer Anton than the backup. A backup from newer code is refused, never downgraded.
- Row counts are checked before migrations on the restored copy, so a mismatch means corruption, not a newer schema.
- Verified with temp databases, a concurrent writer process and a second temp directory only. The drill on a real second machine is pending (`docs/live-checks.md`).

## Hardening after security review

- **What a backup holds**: an unencrypted backup contains everything in the database in plain text: conversation messages, job payloads, approvals, the audit log and `auth_owner` (only hashes and ids for auth, never tokens). Treat it like the database; use `--encrypt` for any copy that leaves the machine.
- **The backup is untrusted input at restore.** The manifest of an unencrypted backup is unsigned, so its checksums guard against accidental corruption only, not against someone with write access to the backup folder. Restore therefore also checks the database itself: after `integrity_check` its `sqlite_master` (tables, indexes, triggers, views and their SQL) must equal the schema this code's migrations build up to the backup's version, in a throwaway database (`schema_mismatch` otherwise, so no foreign trigger or view runs); and `auth_sessions`, `auth_setup_token` and `push_subscriptions` are emptied in the staged copy whatever the manifest says.
- **No downgrade to plain**: an unencrypted backup is refused (`encryption_required`) when `ANTON_BACKUP_KEY` is set or `--require-encrypted` is given. The key is parsed only where used.
- **Encryption binding**: the master key is expanded with HKDF-SHA256 into a file key and a manifest key (distinct `info` strings). Every file's AES-GCM AAD is `backupId \0 stored-path`, with a random 128-bit `backupId` in the manifest, so swapping ciphertexts between files or backups fails with `decrypt_failed`. The manifest carries `manifestMac` (HMAC-SHA256 over the manifest with the MAC field null), checked before anything else when restoring with a key. Rolling back to an older valid backup of the same key is not detectable.
- **Restore atomicity**: the vault is written into a hidden sibling of `--vault-to` first (a case collision or full disk fails as `vault_restore_failed` before the live database is touched) and renamed last. The swap (old database aside, new files in, vault rename) is undone step by step on any failure, so the target ends as it began. `--allow-non-empty` first tries `BEGIN IMMEDIATE` on the live database and refuses with `database_in_use` when a server holds it. An existing `config.restored.json` is never overwritten: a timestamped name is used.
- **Vault selection** uses the real `createVaultPolicy(...).canRead` from `integrations/obsidian` (NFC and case folding, the same `OBSIDIAN_EXCLUDE` parsing); names the policy cannot parse are skipped.
- **Housekeeping**: stale `.staging-*` (backup) and `.restore-staging-*` (restore) directories older than one hour are removed at the start of a run; plaintext intermediates are 0600 and removed in a `finally`.
- **Retention** takes the date from the validated manifest `createdAt`, requires the folder name to match it, skips (never deletes, never counts) future or invalid dates, symlinks, non-directories and folders not owned by the current user, and never throws after a successful backup because of one bad folder.
- **Limits**: at most 10,000 files per manifest and 512 MiB per file (restore verifies and decrypts in memory), as closed errors; the encrypted suffix is checked before it is sliced.

## Date/Status

2026-12-10, Accepted.
