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

## 14.6 Updates

- Pin dependencies through lockfile.
- Review security updates.
- Back up before migrations.
- Keep a rollback path.
- Do not automatically update production integrations without testing.

## 14.7 Remote access

Use private networking such as Tailscale. Require authentication. Avoid public port forwarding. If remote access is enabled, document the threat model and ensure TLS and session protections.

Setup, firewall and exposure check: [remote-access.md](remote-access.md). Threat model and credential rotation: [remote-access-threat-model.md](remote-access-threat-model.md). Decision: [ADR-0062](adr/0062-private-remote-access-tailscale.md).


---

