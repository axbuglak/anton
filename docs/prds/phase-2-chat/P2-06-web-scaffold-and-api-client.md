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
- [ ] Scaffold the app and workspace wiring.
- [ ] Implement the API client with unit tests (mock fetch; SSE parsing from fixtures, reconnect, abort).
- [ ] Build the layout and connection status (health polling).
- [ ] Keyboard-navigable layout, visible focus states.

## Acceptance criteria
- `pnpm dev` runs backend and web; the page shows the shell and a correct connected/disconnected state.
- The API client has no dependency on React.
- Typecheck and lint pass across the workspace.

## Verification
Open the app, stop the backend, confirm the disconnected state appears; restart and confirm recovery.

Spec refs: §4.2, §10.1, §10.5, NFR-008, FR-008.
