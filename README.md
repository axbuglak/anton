# Anton

Personal, self-hosted, AI-provider-agnostic assistant. One backend, many clients. See `CLAUDE.md` for the rules and `docs/prds/README.md` for the build plan.

Status: early build. Phase 0 is done (tooling, config and logging, a server with a health endpoint, docs and ADRs). Phase 1 tooling is done through P1-07: a provider contract, a fake provider, an IBM gateway adapter, the `provider:ask` smoke CLI and opt-in live tests. The real gateway has not been called yet, so the Phase 1 gate is pending your live run (see [live checks](docs/live-checks.md)). P2-01 adds the SQLite foundation (`packages/database`, migrations run at server start; the file is `storage/anton.sqlite`, override with `ANTON_DATABASE_PATH`). P2-02 adds conversation and message repositories (SQLite and an in-memory fake, not yet used by the server). P2-03 adds the streaming event contract, an in-memory event bus and an SSE transport (not yet reachable over HTTP). P2-04 adds the send-message use case: it calls the model provider, streams events and stores the messages, with cancel and a run deadline. P2-05 adds the conversation HTTP API (`/api/v1`, reference in [docs/10_INTERFACES_AND_API.md](docs/10_INTERFACES_AND_API.md)): the whole chat flow works with `curl`, with no web UI yet. `pnpm dev:fake` starts the server with a scripted fake model, and `infrastructure/scripts/p2-05-curl-flow.sh` runs the flow against it. The server listens on loopback only until authentication exists, and browser origins other than its own must be listed in `ANTON_ALLOWED_ORIGINS`. P2-06 adds the web scaffold (`apps/web`, React and Vite: app shell and a connection indicator) and the typed, framework-agnostic client `packages/api-client`. The manual browser check of the connection indicator is still pending. P2-07 adds the chat UI (`apps/web/src/chat`): streaming answers with sanitized Markdown, Stop, error and reconnect states, and recovery by reloading the history and replaying the run (ADR-0018). It is tested in jsdom against the scripted fake model only, so the manual browser check and the real gateway are still pending. Conversation list and routing are P2-08. The built UI is not served by the backend: `pnpm start` runs the API only, and serving the UI is part of P10-01.

## Documentation

- [Specification, split by section](docs/00_README.md): start here. It lists the 20 documents and the rules for working on the project.
- [Build plan](docs/prds/README.md): one PRD per slice, in dependency order.
- [Architecture decision records](docs/adr/README.md): why things are the way they are.
- `pnpm docs:check` verifies the split, the ADR index and relative links.

## Requirements

- Node.js 24 LTS, at least 24.15 (`.nvmrc` pins the exact version). The database uses the built-in `node:sqlite`
- pnpm (version pinned by `packageManager` in `package.json`; enable it with `corepack enable`)

## Commands

| Command                             | What it does                                                                                                                                                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`                      | Install dependencies                                                                                                                                                                                                                                             |
| `pnpm typecheck`                    | Type-check all packages, including tests                                                                                                                                                                                                                         |
| `pnpm lint`                         | ESLint, including import-cycle and package boundary rules                                                                                                                                                                                                        |
| `pnpm test`                         | Run Vitest (a `node` project and the `apps/web` project in jsdom)                                                                                                                                                                                                |
| `pnpm build`                        | Compile the packages to `dist/` (tests excluded), then build the web app to `apps/web/dist`                                                                                                                                                                      |
| `pnpm dev`                          | Run the backend and the web dev server together (`http://localhost:5173`, `/api` proxied to the backend). The backend needs the usual `.env` settings                                                                                                            |
| `pnpm dev:server`                   | Run only the backend with file watching                                                                                                                                                                                                                          |
| `pnpm dev:web`                      | Run only the web dev server on `127.0.0.1:5173`. The proxy target comes from `ANTON_HOST` and `ANTON_PORT` (root `.env` or shell)                                                                                                                                |
| `pnpm start`                        | Run the built server (API only: it does not serve the web UI yet, see P10-01)                                                                                                                                                                                    |
| `pnpm format`                       | Format with Prettier (`format:check` verifies without changing)                                                                                                                                                                                                  |
| `pnpm dev:fake`                     | Development only: the server with a scripted fake model and a temporary database, no gateway credentials needed. Refuses `NODE_ENV=production`. Try it with `infrastructure/scripts/p2-05-curl-flow.sh`. With the UI, run it and `pnpm dev:web` in two terminals |
| `pnpm provider:ask "<prompt>"`      | Send one prompt through the configured provider (`--stream`, `--max-output-tokens`). Needs the `IBM_GATEWAY_*` settings and calls the real gateway                                                                                                               |
| `ANTON_LIVE_TESTS=1 pnpm test:live` | Opt-in live tests against the real gateway (billed, never in CI). Without the flag they are skipped. See `docs/live-checks.md`                                                                                                                                   |

## Web app settings

`VITE_ANTON_API_BASE_URL` is optional and must be non-secret (everything `VITE_*` ends up in the bundle). Leave it empty: the app then calls relative URLs, which is what the dev proxy and the production server expect. If set, it must be an absolute http(s) URL on the same origin as the page, without a `/api/v1` suffix, because the server sends no CORS headers. `vite preview` uses port 4173, which is not in the default `ANTON_ALLOWED_ORIGINS`.

## Phase 2 manual checklist (so far)

Nothing below has been run in a real browser or against the real gateway yet. Start `pnpm dev:fake` and `pnpm dev:web` in two terminals and open `http://localhost:5173`. The full list for P2-07 is in [the PRD](docs/prds/phase-2-chat/P2-07-chat-ui-streaming.md). P2-08 completes this section with the sidebar and history walkthrough.

- [ ] P2-06: stop the backend and see the disconnected state, restart and see it recover.
- [ ] P2-07: a long answer streams in, scrolling up mid-stream is not fought (Jump to latest), Stop keeps the partial text, reload shows the same history.
- [ ] P2-07: stop the backend mid-stream, see Reconnecting… then Reload, restart and Reload shows the saved history.
- [ ] P2-07: hostile pasted text runs no script and loads no image. Enter, Shift+Enter and IME composition behave. Light, dark and 360 px layouts look right. VoiceOver announces transitions only.
- [ ] The same flow against the real gateway (your run, see [live checks](docs/live-checks.md)).

## Layout

Packages are created by the PRD that first needs them. The target layout and the import rules that lint enforces are in `docs/prds/00-target-architecture.md`.

## Tooling notes

- TypeScript 7 is the compiler (`tsc`). `typescript-eslint` does not support it yet, so the `typescript` package is aliased to `@typescript/typescript6` for the linter, and TypeScript 7 is installed as `typescript-7`. See `docs/adr/0001-tooling.md`.
- Dependency build scripts are blocked by default. Only `esbuild` is allowed (`allowBuilds` in `pnpm-workspace.yaml`).
- Secrets live in a local, gitignored `.env`. Never commit one.
