---
type: Decision
title: Web client scaffold and typed API client (P2-06)
description: "React and Vite shell in apps/web plus a framework-agnostic packages/api-client with strict response parsing and SSE over fetch (not EventSource) with Last-Event-ID reconnect; production serving, CSP and security headers are deferred to P10-01."
tags: [web, api-client, sse, vite, react, p2-06, security, csp]
generated: { by: agent/mcp, at: "2026-12-02T21:14:08Z" }
status: stable
---

Full record: docs/adr/0017-web-client-and-api-client.md. Reference: docs/10_INTERFACES_AND_API.md (10.5), docs/04_TECH_STACK.md (4.2). Code: packages/api-client/src (http, sse, errors), apps/web/src (app, layout, connection, config), apps/web/vite.config.ts and apps/web/config, apps/server/src/api/api-client-contract.integration.test.ts. Status: done except the manual real-browser check (stop backend, disconnected, restart, recovered), which is pending; only jsdom tests exist.

## Structure
- packages/api-client (@anton/api-client): no React, no DOM (lint bans browser globals). createApiClient({baseUrl, fetch, requestTimeoutMs=15000, random, setTimer, clearTimer}) with getHealth, listConversations, createConversation, getConversation, updateConversation, listMessages, sendMessage, cancelRun and streamRunEvents (AsyncGenerator of AntonEvent). Depends on domain and shared only.
- apps/web (@anton/web): Vite 8 and React 19 shell. Uses api-client and shared only. dangerouslySetInnerHTML is banned by lint. packages/shared gained healthResponseSchema.
- The client-to-server contract test lives in apps/server (22 cases, real HTTP via ApiHarness) because the server is the composition root.

## Client behavior
- Every response is parsed with the shared strict schemas. Non-GET always sends Content-Type application/json. Ids are validated before URLs are built. Bounded bodies: error 16 KiB, JSON 32 MiB, SSE line and frame 2 MiB.
- Typed errors with fixed messages: ApiError, ReplayGapError (410 replay_gap), UnexpectedResponseError (no_error_envelope or invalid_body), NetworkError, StreamAbandonedError, StreamProtocolError, InvalidArgumentError.
- SSE over fetch streaming, not EventSource: manual Last-Event-ID, abort, visible HTTP status and JSON error body (404 vs 410), own backoff and terminal-stop logic, one request path for a future auth header (no tokens in query strings).
- Reconnect: Last-Event-ID resume, full-jitter backoff base 500 ms max 15 s, server retry clamped 250 to 30000, 8 consecutive failures end in StreamAbandonedError, 45 s idle timeout (three missed 15 s heartbeats), dedupe by seq, a gap gives one immediate reconnect then StreamProtocolError, unknown event types or versions are skipped but their seq advances, runId must match, 503 sse_capacity, 503 shutting_down and 502 to 504 without envelope are retried, 404, 410, 400 and 403 are terminal. afterSeq at or after a finished run's terminal seq ends in StreamAbandonedError after the retry budget: resume from the last received seq, read finished runs from the messages endpoint.

## Web shell
- Skip link, landmarks, two-panel grid collapsing under 720 px with an inert main while the drawer is open, CSS variable theme, prefers-reduced-motion, ErrorBoundary with fixed text.
- Connection monitor: polls /api/v1/health, connecting to connected, two consecutive failures to disconnected, interval 5 s connected and 2 s otherwise, 3 s probe timeout, immediate probe on visibilitychange and online, reasons unreachable, forbidden, error.
- VITE_ANTON_API_BASE_URL is optional, non-secret, empty or an absolute same-origin http(s) URL without /api/v1 suffix (the server sends no CORS).
- Dev server on 127.0.0.1:5173 strictPort, /api/ proxied with changeOrigin to ANTON_HOST and ANTON_PORT from root .env or shell, server.fs allow list (web app, packages, node_modules) and deny of storage and sqlite files, type-check output in apps/web/.cache.
- Scripts: pnpm dev (backend and web in parallel), dev:server, dev:web, dev:fake (server only: run it with dev:web in two terminals), build (tsc build then vite build). pnpm dev needs gateway env, dev:fake reads MODEL_PROVIDER from .env too (local quirk).
- The built UI is NOT served: pnpm start has no UI. Production serving, CSP and headers are P10-01. vite preview (port 4173) is not in the server's origin allowlist.

## Dependencies (exact pins, MIT, no install scripts, no allowBuilds change)
react and react-dom 19.3.1, vite 8.3.8, @vitejs/plugin-react 6.3.0, @types/react and @types/react-dom 19.3.0 (apps/web); jsdom 31.0.1, @testing-library/react 16.3.3, @testing-library/dom 10.4.2, eslint-plugin-react-hooks 7.1.1 (root dev). Rejected: TanStack Query (revisit in P2-08), router (P2-08), user-event and jest-dom (deferred to P2-07, which then did not add them: fireEvent suffices), eslint-plugin-react and jsx-a11y (ESLint 9 peer cap), zod in web, @fastify/static, EventSource, happy-dom, pnpm minimumReleaseAge (rejects 13 locked packages).

## Known limitations and risks
- React Native fetch has no streaming body: mobile needs a polyfill (P9).
- Response DTOs and the error code enum are parsed strictly, so an older client breaks on additive server changes. Deferred to P9.
- No CSP or security headers exist anywhere yet.
- pnpm audit --prod is clean. Full pnpm audit shows one pre-existing critical advisory, cross-spawn 7.0.6 (GHSA-ghv9-86vm-4v8m, Windows-only, dev-only via eslint); bump when eslint allows.
- Security review: no critical or high findings. Fixed: dev-server fs scope, type-check output in dist.

## Obligations for later PRDs
- P2-07: done in decisions/chat-ui-and-markdown-rendering (ReplayGapError and run_not_found handled by reload and replay, reattach through activeRunId, useRun hook, sanitizing renderer). user-event and jest-dom were not added.
- P2-08: router and the list-caching decision (query library or plain hooks), failed and cancelled messages from status.
- P10-01: serve only index.html and assets/ from apps/web/dist; send CSP default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none', plus X-Content-Type-Options nosniff and Referrer-Policy no-referrer, in production only; same-origin UI or allowlisted prod origin. frame-ancestors matters before Phase 5 approval buttons.
- P5-06: auth header goes into the shared request path of the client.

# Related Concepts
- [Conversation HTTP API, access policy and dev fake model (P2-05)](conversation-http-api.md): Consumes the P2-05 routes and fulfils its client obligations (relative URLs, proxy changeOrigin, JSON content type, shared schemas).
- [Event contract and SSE transport (P2-03)](event-contract-and-sse.md): Reads the SSE stream with Last-Event-ID replay, heartbeats and the 404 or 410 or 503 pre-stream errors defined there.
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): Adds apps/web and packages/api-client under the client rule: api-client and shared only, no credentials, no orchestration.
- [Monorepo tooling choices](monorepo-tooling.md): Adds Vitest projects, web scripts and React lint rules to the tooling.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): Server responses and model output are untrusted in the client: strict parsing, no raw HTML, CSP required before serving.
- [Chat UI, run state and Markdown rendering (P2-07)](chat-ui-and-markdown-rendering.md): Builds the chat UI on this client and fulfils the P2-07 obligations recorded here.
