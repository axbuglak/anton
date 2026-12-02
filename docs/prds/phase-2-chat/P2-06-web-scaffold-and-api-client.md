# P2-06 — Web scaffold and typed API client

**Phase:** 2 · **Depends on:** P2-05 · **Size:** M

## Goal
A React + Vite app that builds, talks to the backend through a typed client, and has the base layout. No chat logic yet.

## Scope
- `apps/web` (React, Vite, TypeScript strict); dev proxy to the backend.
- `packages/api-client`: typed functions for the P2-05 routes plus an SSE reader (reconnect with `Last-Event-ID`, abort support). Framework-agnostic so mobile and desktop can reuse it.
- App shell: two-panel responsive layout (sidebar and main), connection-status indicator, error boundary.
- Light styling with CSS variables; reduced-motion media query respected from day one.
- Server state through a small query library, or plain hooks if simpler.

## Out of scope
Chat UI (P2-07), history (P2-08).

## Design
- The client imports DTO types and event schemas from `packages/shared`; it never imports server code.
- No orchestration logic in the web app. It sends messages and renders events.
- Backend base URL comes from env, never hardcoded.

## Tasks
- [x] Scaffold the app and workspace wiring: `apps/web` (`@anton/web`), `packages/api-client` (`@anton/api-client`), Vitest `test.projects`, ESLint rules for React hooks and the client boundary.
- [x] Implement the API client with unit tests (mock fetch; SSE parsing from fixtures, reconnect, abort): `packages/api-client/src/**/*.test.ts`, plus a real-server contract test in `apps/server/src/api/api-client-contract.integration.test.ts` (22 cases).
- [x] Build the layout and connection status (health polling): `apps/web/src/layout`, `apps/web/src/connection`.
- [x] Keyboard-navigable layout, visible focus states: skip link, landmarks, drawer with an `inert` main on narrow screens, focus-visible styles. Checked in jsdom tests only, not in a real browser.

## Acceptance criteria
- [x] `pnpm dev` runs backend and web; the page shows the shell and a correct connected/disconnected state. The state machine is covered by jsdom tests with a fake client (`connection-monitor`, `use-connection-status`, `ConnectionIndicator`, `App`). Real-browser rendering is part of the pending verification below. Note that `pnpm dev` starts the real server, which needs the gateway settings in `.env`: use `pnpm dev:fake` and `pnpm dev:web` in two terminals for the scripted fake model.
- [x] The API client has no dependency on React (its dependencies are `@anton/domain` and `@anton/shared`, and lint bans browser globals in the package).
- [x] Typecheck and lint pass across the workspace (see the report).

## Verification
- [ ] Open the app, stop the backend, confirm the disconnected state appears; restart and confirm recovery. **Pending**: not done in a real browser. Only jsdom tests exist.

## Completion notes

Deviations and additions beyond the PRD, all recorded in [ADR-0017](../../adr/0017-web-client-and-api-client.md):
- **The SSE reader is built into the client** (the PRD said "an SSE reader" inside the client package, which it is) on `fetch` streaming, not `EventSource`, so `Last-Event-ID`, abort, HTTP status and error bodies, our own backoff and a future auth header all work. Reconnect: full-jitter backoff (500 ms to 15 s), 8 consecutive failures end in `StreamAbandonedError`, 45 s idle timeout, dedupe by `seq`, one immediate reconnect on a gap, unknown event types skipped.
- **Plain hooks, no query library** (the PRD allowed either). The shell has a single health poll, so TanStack Query was rejected for now. P2-08 decides again for conversation lists.
- **`healthResponseSchema` added to `packages/shared`** so the health response is a shared contract.
- **Client-side hardening** beyond the PRD: ids validated before URL building, bounded response bodies, fixed-text typed errors, and a base URL setting (`VITE_ANTON_API_BASE_URL`) that must be empty or same-origin.
- **Contract test placed in `apps/server`**, the composition root, so the real routes and the real client run together over HTTP.
- **Vite dev server hardening**: `server.fs` allow and deny lists, type-check output in `apps/web/.cache`, proxy target from `ANTON_HOST` and `ANTON_PORT`.
- **New dependencies** (exact pins, MIT, no install scripts): react 19.3.1, react-dom 19.3.1, vite 8.3.8, @vitejs/plugin-react 6.3.0, @types/react 19.3.0, @types/react-dom 19.3.0, jsdom 31.0.1, @testing-library/react 16.3.3, @testing-library/dom 10.4.2, eslint-plugin-react-hooks 7.1.1. Rejected: TanStack Query, a router, user-event, jest-dom, eslint-plugin-react, jsx-a11y, `@fastify/static`, `EventSource`, `happy-dom`.
- **Not in this PRD**: serving the built UI. `pnpm start` has no UI yet, and the CSP and security headers are P10-01.
- The PRD's `useRun` hook is P2-07, not here.
- Known limitations: React Native `fetch` has no streaming body (P9), strict response and error-code parsing breaks older clients on additive server changes (revisit in P9), no CSP or security headers exist yet, and `pnpm audit` reports one pre-existing critical advisory for `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, Windows-only, dev-only via ESLint). `pnpm audit --prod` is clean. `vite preview` (port 4173) is not in the server's default Origin allowlist.

P2-07 inherits:
- Handle `410 replay_gap` (`ReplayGapError`) by reloading messages from the messages endpoint, then continue. Reattach on load through `activeRunId`. A `404 run_not_found` on reattach is handled the same way.
- Resume a stream from the last received `seq`. An `afterSeq` at or after the terminal `seq` of a finished run ends in `StreamAbandonedError` after the retry budget, so read a finished run from the messages endpoint instead.
- Add `@testing-library/user-event` and `jest-dom` when the composer needs them.
- A sanitizing Markdown renderer. `dangerouslySetInnerHTML` is banned by lint, so render as text or through a sanitizer.
- The CSP in P10-01 constrains what the renderer may load (no inline scripts, `img-src 'self' data:`).

P2-08 inherits: the router (`/c/:id`), the decision whether conversation lists need a query library, and showing failed and cancelled messages from `status`.

Spec refs: §4.2, §10.1, §10.5, NFR-008, FR-008.
