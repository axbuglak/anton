# P10-01 — Docker image and Compose

**Phase:** 10 · **Depends on:** P5-06, P2-08 · **Size:** M

## Goal
A reproducible container deployment for a Linux host, while direct Node runs stay supported for development.

## Scope
- Multi-stage Dockerfile: build, then a slim runtime image with a non-root user. Check the SQLite binding builds or ships prebuilt binaries for both amd64 and arm64 (a mini-PC and a Raspberry Pi differ).
- `compose.yaml`: the app service, persistent volumes for data (SQLite, uploads, backups, logs) and a read-write or read-only vault mount per config, an env file, restart policy, a healthcheck, resource limits.
- Static web assets served by the backend or a tiny static server. No extra gateway in the first version.
- The container listens on an internal port. Publishing it is a deliberate, documented choice (see P10-04).
- Secrets are supplied through the env file or Docker secrets, and are never baked into the image. A build-time check confirms none are in the image layers.
- Multi-arch build instructions.

## Out of scope
Kubernetes, orchestration, a reverse proxy.

## Design
- The container has a read-only root filesystem where possible, with writable volumes only for data. No Docker socket mount.

## Tasks
- [ ] Dockerfile and Compose.
- [ ] A smoke script: build, start, health check, a chat roundtrip against the fake provider.
- [ ] Image scan for leaked secrets and `.env` files.
- [ ] Document the vault mount and permissions.

## Acceptance criteria
- `docker compose up` gives a working instance with data persisting across restarts.
- The container runs as non-root.
- No secrets in the image.

## Verification
Rebuild from a clean machine, recreate the container, and confirm the data is intact.

Spec refs: §14.3, §4.6, §15 Phase 10.
