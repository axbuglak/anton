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

