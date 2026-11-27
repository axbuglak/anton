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


---

