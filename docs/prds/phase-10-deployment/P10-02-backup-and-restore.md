# P10-02 — Backup and restore

**Phase:** 10 · **Depends on:** P10-01 · **Size:** M

## Goal
Backups that have been restored at least once. The spec says an untested backup is not verified.

## Scope
- `infrastructure/scripts/backup` and `restore`. The SQLite backup uses the online backup API (or `VACUUM INTO`), never a raw copy of a live WAL database.
- Contents: the database, uploads, application config without secrets, and optionally the vault (off by default if the user has their own vault backup). Secrets are backed up separately and encrypted, or documented as out of scope.
- Backup files are timestamped, checksummed and optionally encrypted. Retention policy: keep N daily and M weekly.
- Automated through a scheduled job (P7-02) or a host cron, with a notification on failure (P7-05).
- A restore procedure into a clean instance, plus a verification step: migrations apply, the integrity check passes, row counts match the manifest.
- Pre-migration backup: before applying pending migrations, take a backup automatically (spec §14.6).
- The index is derived, so restore can skip it and rebuild.

## Out of scope
Off-site storage setup (document options only).

## Design
- A backup manifest (JSON) records versions, schema version and checksums, so restore can refuse a mismatched backup.

## Tasks
- [ ] Backup and restore scripts with the manifest.
- [ ] Integration test: populate, back up while writing, restore to a temp location, compare.
- [ ] Do a real restore drill on a second directory or machine and record the result.
- [ ] Document the runbook.

## Acceptance criteria
- A backup taken during writes restores to a consistent database.
- The restore drill is documented and passed.
- Backup failure produces a notification.

## Verification
Run the drill, then start the app on the restored data and open a recent conversation.

Spec refs: §14.5, §14.6, §12.4, §15 Phase 10.
