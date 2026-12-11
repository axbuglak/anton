# 14. Deployment and Operations

## 14.1 Development on macOS

The first environment is the user's MacBook.

Requirements:
- Supported Node.js LTS.
- Package manager and lockfile.
- SQLite library compatible with the selected Node version.
- Git.
- Optional Docker Desktop if using containers locally.

The project should support:
- `dev` mode for backend and web.
- `test`.
- `typecheck`.
- `lint`.
- `build`.
- `start`.

Provide a clear setup guide and `.env.example`.

## 14.2 Local data directories

Use configurable paths. Example conceptual layout:

```text
data/
  Anton.sqlite
  uploads/
  cache/
  logs/
  backups/
```

The Obsidian vault should remain at its user-selected path, not be copied into the repository.

## 14.3 Linux deployment

Later deployment target is a Linux mini-PC or Raspberry Pi.

Use Docker Compose or a documented system service. Keep:
- Application image/code.
- Persistent data volume.
- Vault mount or synchronization path.
- Environment file/secret mechanism.
- Backup destination.
- Private network access.

Do not expose the database or internal services to the internet.

### Container deployment (P10-01, ADR-0060)

From the repo root:

```bash
cp infrastructure/docker/env.production.example .env.production   # edit origins and gateway settings
docker compose -f infrastructure/docker/compose.production.yaml up -d --build
docker compose -f infrastructure/docker/compose.production.yaml logs anton | grep "SETUP TOKEN"
```

Open `http://localhost:3000` and pair with the one-time setup token printed in the log (ADR-0042). `podman compose` works the same way. Multi-arch: `docker buildx build --platform linux/amd64,linux/arm64 -f infrastructure/docker/Containerfile.production -t anton:local .`

- The image runs as the non-root `node` user with a read-only root filesystem. Writable: the `anton-data` volume at `/data` (SQLite file, WAL, migration backups) and a tmpfs `/tmp`. Secrets come from `.env.production` only, which is gitignored and excluded from the build context.
- The container listens on `0.0.0.0:3000` inside, which the server allows only with `ANTON_AUTH_MODE=required` and `ANTON_ALLOWED_ORIGINS`. Compose publishes it on the host's `127.0.0.1` only. Reaching it from other devices is P10-04 (Tailscale and HTTPS), not a port change to `0.0.0.0`.
- Vault: add `-f infrastructure/docker/compose.vault.yaml` and set `ANTON_VAULT_DIR` to the vault's host path. The vault is mounted read-only and `Anton/` is a separate writable mount, the only place Anton writes. Create `Anton/` first. The container user is uid 1000: it needs read access to the vault and write access to `Anton/` (on Linux `chown`/ACL, on a Mac host the VM share applies its own mapping). Set `OBSIDIAN_WATCH=false` on network or synced mounts where file events do not arrive.
- Secret scan of an image: `docker run --rm anton:local sh -c 'find / -name ".env*" -not -path "/proc/*" 2>/dev/null'` must print nothing, and `docker history --no-trunc anton:local` must show no key.

## 14.4 Hardware choice

Do not select hardware before measuring real workloads.

A mini-PC is the preliminary preferred option because it generally offers more CPU, memory and storage headroom for document processing and local speech recognition.

A Raspberry Pi remains possible for a lightweight assistant that relies on cloud model inference and avoids heavy local processing.

Benchmark:
- Idle RAM.
- Peak RAM during model requests and indexing.
- CPU during embedding/OCR/STT.
- Disk growth.
- Response latency.
- Recovery after restart.

### Benchmark script (P10-05, ADR-0063)

`pnpm bench:host` (needs `pnpm exec tsc -b tsconfig.build.json` first) writes one JSON result, schema version 1, that is comparable between machines. Options: `--out result.json`, `--notes N`, `--conversations N`, `--burst N`, `--conversations-per-day N` (default 20, the stated assumption behind the disk extrapolation), `--large` (5000 notes, 500 conversations), `--smoke` (tiny, for a check that the script works). `pnpm bench:host -- --compare a.json b.json` prints a table.

What it measures: time from spawn to a healthy `/api/v1/health` (the built server, a free loopback port, a temp database and a minimal environment), idle RSS, peak RSS during a scripted burst of requests, restart recovery (SIGTERM, then start on the same database, time to healthy), cold and unchanged FTS indexing and in-process query latency on a generated vault, SQLite write and read latency (p50, p95, WAL) and disk growth per generated conversation extrapolated per day. It reads no real vault or database, calls no gateway and writes no host name, user name, address, path or environment value. First-token latency is `not_measured` (it is the gateway's, not the host's). Local embeddings, local STT and OCR are `not_measured` with a checklist in the JSON; they are run by hand on a candidate (voice samples are the user's, P8-03).

### Results (pending user runs)

The numbers below are filled by running the script on each machine. None has been run on real hardware yet. Keep the JSON files with the notes.

| Metric                           | Mac baseline | Mini-PC | Raspberry Pi |
| -------------------------------- | ------------ | ------- | ------------ |
| CPU, cores, RAM                  | pending      | pending | pending      |
| Startup to healthy (ms)          | pending      | pending | pending      |
| Restart to healthy (ms)          | pending      | pending | pending      |
| Idle RSS (MB)                    | pending      | pending | pending      |
| Peak RSS in burst (MB)           | pending      | pending | pending      |
| First index, N notes (ms)        | pending      | pending | pending      |
| Unchanged reindex (ms)           | pending      | pending | pending      |
| Search p50 / p95 (ms)            | pending      | pending | pending      |
| SQLite write p50 / p95 (ms)      | pending      | pending | pending      |
| SQLite read p50 / p95 (ms)       | pending      | pending | pending      |
| Disk growth (MB/day, assumption) | pending      | pending | pending      |
| First token (ms, gateway)        | pending      | pending | pending      |
| Local embeddings fit             | pending      | pending | pending      |
| Local STT fit                    | pending      | pending | pending      |
| OCR fit                          | pending      | pending | pending      |

### Decision matrix (hypothesis, to be revised by the data)

The hypothesis from the PRD, not a finding: a Raspberry Pi suits a cloud-inference-only assistant, and a mini-PC suits local STT, embeddings and OCR. Each cell is filled from the table above ("comfortable", "tight", "no").

| Feature                               | Mac baseline | Mini-PC | Raspberry Pi |
| ------------------------------------- | ------------ | ------- | ------------ |
| Chat, tools, approvals (cloud model)  | pending      | pending | pending      |
| FTS index over the real vault size    | pending      | pending | pending      |
| Local embeddings (P4-11)              | pending      | pending | pending      |
| Local STT (P8-03)                     | pending      | pending | pending      |
| OCR (later)                           | pending      | pending | pending      |
| Restart recovery inside the target    | pending      | pending | pending      |
| Disk for one year at assumed use      | pending      | pending | pending      |

The choice is the user's, after real runs. The recommendation lives in [ADR-0063](adr/0063-hardware-benchmarking-and-recommendation.md) (Proposed).

### Final Phase 10 checklist

Closed on the chosen host, not the Mac. Each item has a row in [live-checks.md](live-checks.md).

- [ ] Benchmark JSON stored for the Mac and every candidate, table above filled, ADR-0063 Accepted.
- [ ] Deployment from a clean checkout with `compose.production.yaml` is reproducible (P10-01).
- [ ] Backup restore drill passed on the host (P10-02).
- [ ] Restart and recovery drill passed on the host (P10-03).
- [ ] Private access works from a phone and no internal port answers off the tailnet (P10-04).
- [ ] No internal port is published beyond the host's loopback.
- [ ] Resource use is documented and the hardware decision follows from the numbers.

## 14.5 Backups

Back up:
- SQLite database.
- Obsidian vault (if the user wants it included; avoid duplicating an existing backup strategy).
- Application configuration without secrets, or securely encrypted secrets separately.
- User-uploaded files.
- Important generated artifacts.

Test restoration. A backup that has never been restored is not verified.

### Backup and restore runbook (P10-02, ADR-0061)

Backup (host, cron or by hand; in the container run the same command inside it):

```bash
pnpm backup --out /path/to/backups [--keep-daily 7] [--keep-weekly 4] [--include-vault] [--encrypt]
```

It writes `anton-backup-<UTC>/` with `anton.sqlite` (a consistent `VACUUM INTO` snapshot taken while the server runs), `config.json` (allowlisted non-secret settings and the policy file text) and `manifest.json` (versions, schema version, sha256 per file, row counts). An unencrypted backup holds messages, job payloads, approvals, the audit log and `auth_owner` in plain text: guard it like the database. Never included: `.env`, API keys, session tokens (sessions and push subscriptions are cleared in the copy: pair again and re-enable notifications on each device after a restore) and, unless `--include-vault`, the vault. `--encrypt` uses AES-256-GCM with the key from `ANTON_BACKUP_KEY` (`openssl rand -hex 32`); keep the key outside the backup and outside the repository, a lost key means an unreadable backup. On failure the exit code is 1 and the only output is `anton backup error: <code>`. For cron: `0 3 * * * cd /opt/anton && pnpm backup --out /srv/anton-backups || echo "anton backup failed" | mail -s anton you@example.com`. Failure notification through the job queue arrives with P7-05. Off-site storage: copy the folder with `rsync`, `rclone` or a restic repository; encrypt first when the target is not yours.

Restore into a clean data directory (stop the server on the target first):

```bash
pnpm restore --from /path/to/anton-backup-<UTC> --to /path/to/new-data-dir [--vault-to /path/to/empty-vault-dir]
ANTON_DATABASE_PATH=/path/to/new-data-dir/anton.sqlite pnpm start
```

Restore checks the manifest, the schema version (a backup from newer code is refused), every checksum, the integrity check and the row counts, and applies migrations, all on a staged copy before anything is moved into place. A non-empty target is refused; `--allow-non-empty` moves the old `anton.sqlite*` into `pre-restore-<UTC>/` instead of deleting. Afterwards read `config.restored.json` and re-create `.env` by hand with your keys, pair the browser again, re-enable push notifications on each device (subscriptions are not restored), and run reindex (`POST /api/v1/memory/reindex`) because the search index is derived.

Error codes: `encryption_required` (key set or `--require-encrypted`, backup is plain), `database_in_use` (a server holds the live database), `file_too_large`, `vault_restore_failed`, `invalid_arguments`, `config_invalid`, `backup_source_missing`, `backup_output_exists`, `backup_failed`, `manifest_missing`, `manifest_invalid`, `checksum_mismatch`, `schema_newer_than_code`, `schema_mismatch`, `target_not_empty`, `vault_target_not_empty`, `key_missing`, `key_invalid`, `decrypt_failed`, `integrity_check_failed`, `row_count_mismatch`, `restore_migration_failed`, `restore_failed`, `internal_error`.

Drill result: the automated drill (`apps/server/src/backup/backup-restore.test.ts`) backs up while another process writes, restores into a second directory and compares content and row counts: passed. The drill on a second machine is pending (`docs/live-checks.md`).

## 14.6 Updates

- Pin dependencies through lockfile.
- Review security updates.
- Back up before migrations.
- Keep a rollback path.
- Do not automatically update production integrations without testing.

## 14.6a Health, status and recovery (P10-03, ADR-0064)

| Endpoint                    | Access        | Meaning                                                                                                                |
| --------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/health`        | public        | Liveness: the process answers. No dependency, no detail.                                                               |
| `GET /api/v1/ready`         | public        | Readiness: 200 or 503 with `{status}` only. Per-check detail is in the authenticated status.                          |
| `GET /api/v1/system/status` | authenticated | Uptime, memory, DB and WAL size, free disk, job counts, dead letters (24 h), provider calls and p50/p95, integrations. |

`docker ps` follows readiness (the `HEALTHCHECK` calls `/api/v1/ready`), so the container turns unhealthy when the database cannot be read or is at another schema version, or when the job worker has shown no sign of life for three of its intervals. A worker that is not running and a missing model are `n/a`, not failures: an instance without a model is healthy. `/health` is the liveness probe (use it for restart decisions in orchestrators); `/ready` is the readiness probe (traffic and `docker ps`). A failing integration never changes readiness: read it in the integrations view or in the status.

Logs go to stdout as JSON with a `requestId` on every request line and a `runId` on run lines. Rotation is Docker's or the host's: set `logging: {driver: json-file, options: {max-size: 10m, max-file: "5"}}` in Compose if the host default is unbounded. Keys and `ANTON_REDACTION_LITERALS` are masked in logs.

Disk watch (every 15 minutes, one notification per crossing, nothing is deleted): `ANTON_DISK_WARN_DB_MB` (default 1024), `ANTON_DISK_WARN_WAL_MB` (256), `ANTON_DISK_WARN_FREE_PERCENT` (10); 0 turns one off. A big WAL is reported, not truncated: restart the server, or run `PRAGMA wal_checkpoint(TRUNCATE)` yourself.

Recovery drill: `pnpm exec tsc -b tsconfig.build.json && pnpm recovery:drill [--out storage/recovery-drill.json]` (`--out` must be a relative path inside `storage/`) runs on a temp directory with a fake model and prints nine pass or fail checks. On the target host also run the container variant: start the stack, make a run wait on an approval, `docker kill anton`, `docker compose up -d`, then check `docker ps` (healthy again), the approval is still pending in the UI and decidable once, and `GET /api/v1/system/status` shows no job stuck in `running`.

## 14.7 Remote access

Use private networking such as Tailscale. Require authentication. Avoid public port forwarding. If remote access is enabled, document the threat model and ensure TLS and session protections.

Setup, firewall and exposure check: [remote-access.md](remote-access.md). Threat model and credential rotation: [remote-access-threat-model.md](remote-access-threat-model.md). Decision: [ADR-0062](adr/0062-private-remote-access-tailscale.md).


---

