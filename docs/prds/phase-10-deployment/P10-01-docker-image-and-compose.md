# P10-01 — Docker image and Compose

**Phase:** 10 · **Depends on:** P5-06, P2-08 · **Size:** M

## Goal
A reproducible container deployment for a Linux host, while direct Node runs stay supported for development.

## Scope
- Multi-stage Dockerfile: build, then a slim runtime image with a non-root user. Check the SQLite binding builds or ships prebuilt binaries for both amd64 and arm64 (a mini-PC and a Raspberry Pi differ).
- `compose.yaml`: the app service, persistent volumes for data (SQLite, uploads, backups, logs) and a read-write or read-only vault mount per config, an env file, restart policy, a healthcheck, resource limits.
- Static web assets served by the backend or a tiny static server. No extra gateway in the first version. P2-06 builds `apps/web/dist` but nothing serves it yet, and `pnpm start` has no UI until this PRD (ADR-0017).
- Serve only `index.html` and `assets/` from `apps/web/dist`. Do not copy type-check output, source maps or any other file from the web app into the image or the served directory.
- SPA fallback for History API routes (P2-08, [ADR-0019](../../adr/0019-conversation-navigation-and-history-ui.md)): the UI uses paths such as `/c/:id`, so the server must answer `index.html` for GET requests whose path is not `/api/*` and not an existing file, keep a JSON `404` in the standard error shape for unknown `/api/*` paths, and send a CSP that works with the History API (no inline script is needed for it). A reload or a deep link on `/c/:id` must open the conversation, and an unknown `/api/*` path must never return HTML.
- Security headers on the served UI, sent by the server in production only (Vite's dev server needs inline scripts, so none apply in development):
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `frame-ancestors 'none'` matters before the approval buttons of Phase 5 exist (clickjacking).
- Origin policy: serve the UI from the same origin as the API (preferred), or list the production origin in `ANTON_ALLOWED_ORIGINS`. Note that `vite preview` uses port 4173, which is not in the default allowlist.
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
- [ ] Tests: the served UI carries the three headers above, only `index.html` and `assets/` are reachable, and the API answers the same as before. GET `/c/<id>` returns `index.html`, and an unknown `/api/...` path returns the JSON `404`.

## Acceptance criteria
- `docker compose up` gives a working instance with data persisting across restarts.
- The container runs as non-root.
- No secrets in the image.

## Verification
Rebuild from a clean machine, recreate the container, and confirm the data is intact.

Spec refs: §14.3, §4.6, §15 Phase 10.
