# ADR-0060: Production image, Compose and serving the web UI

- Status: Accepted
- Date: 2026-12-10

## Context

`pnpm start` ran the API only: the built web app (`apps/web/dist`) was served by nothing (ADR-0017). Phase 10 needs a reproducible Linux deployment. The server refuses a non-loopback bind unless `ANTON_AUTH_MODE=required` and `ANTON_ALLOWED_ORIGINS` are set (ADR-0042), and the system prompt file must ship next to `dist/` (ADR-0024).

## Decision

- **The backend serves the UI** (`apps/server/src/app/serve-web.ts`), same origin as the API, with no extra gateway or new dependency. It is registered last in `buildApp` and only when `webRoot` is passed. `main.ts` passes it in `NODE_ENV=production` only, when `apps/web/dist/index.html` exists, so development (Vite) and tests are unchanged.
- **What is reachable**: `GET /` and any path whose last segment has no dot answer `index.html` (History API routes such as `/c/:id`, ADR-0019); `GET /assets/<file>` answers a file under `assets/` whose extension is on an allowlist (js, css, fonts, images; never `.map`). Everything else is the standard JSON 404. `/api` and `/api/*` never get HTML: an unknown API path is the JSON 404. Asset paths are decoded, refused when they contain `..`, empty segments, `\` or NUL, and resolved with `realpath` so a symlink cannot leave `assets/`.
- **Headers** on the UI responses only: the CSP from P10-01 (`default-src 'self'` ... `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. The built page has no inline script or style. API responses are unchanged.
- **Auth**: the UI is static and secret-free, and it must load before pairing, so the auth hook treats the catch-all `GET /*` (and HEAD) as public for non-`/api` paths. This is not an entry in `PUBLIC_ROUTES` (that allowlist, and its test, stay exact and name API routes only): it is a separate branch keyed on the route pattern `/*` and `!isApiPath(url)`. An unknown `/api/...` path is still 401 in `required` mode (no route oracle), and writes to a UI path are 401. Tests cover this.
- **Image** (`infrastructure/docker/Containerfile.production`): three stages (build with the full install and `tsc -b` plus `vite build`; production dependencies of `@anton/server...` only; a runtime stage). The runtime copies compiled `dist/` of each package, `packages/database/migrations`, `apps/server/prompts`, and only `index.html` and `assets/` of the web build. Non-root `node` user, `NODE_ENV=production`, default bind `127.0.0.1`, a `HEALTHCHECK` through Node's `fetch` on `/api/v1/health`. SQLite is `node:sqlite`, so there is no native module to compile and amd64 and arm64 build the same way (`docker buildx build --platform linux/amd64,linux/arm64`).
- **Compose** (`compose.production.yaml`): env file `.env.production` (required, gitignored and dockerignored), `ANTON_HOST=0.0.0.0` inside the container with the port published on the host's `127.0.0.1` only, a named volume for `/data`, read-only root filesystem with a small tmpfs `/tmp`, `cap_drop: ALL`, `no-new-privileges`, memory, CPU and pids limits, `restart: unless-stopped`, healthcheck. The example env file sets `ANTON_AUTH_MODE=required` and an origin list, so the container cannot start unprotected: the server's own guard refuses otherwise. `compose.vault.yaml` is an opt-in override: the vault read-only, and `Anton/` as a second, writable bind inside it.
- The dev Containerfile and `compose.yaml` stay as they are.

## Alternatives

- `@fastify/static`: rejected, a new dependency for about 100 lines, and its defaults serve every file in a directory, which the PRD forbids.
- A separate static server or reverse proxy container: rejected for the first version (PRD), and it would add a second origin.
- Adding the UI route to `PUBLIC_ROUTES`: rejected, the list holds exact route patterns and a catch-all would make the "new public route needs review" test meaningless.
- A bind mount of the whole vault read-write: rejected, the vault policy (ADR-0028) already limits writes to `Anton/`, and the mount gives a second layer.

## Consequences

- Accepted route oracle: `//api/x` and `/API/x` are not API paths, so they fall to the SPA catch-all and return the static shell with 200 (no data), while the real `/api` paths return 401 without a session. The shell is public anyway, so nothing is revealed.
- API responses get `Cache-Control: no-store` from an `onSend` hook (routes that set their own value keep it). The CSP also carries `form-action 'none'`.
- A request for any non-API, dot-free GET path returns the SPA shell with 200, as every SPA does. A mistyped link does not show a server 404; the web router shows its own not-found view.
- The image build and run are verified only where a container runtime was available (see `docs/live-checks.md`). Docker itself and the arm64/amd64 split are not verified.
- With `read_only: true`, anything that writes outside `/data` and `/tmp` fails. The server writes only the database, its WAL and migration backups next to it (`/data`).
- Pairing over plain http on a non-Safari browser needs `ANTON_COOKIE_SECURE=false`; real remote access needs HTTPS (P10-04).
