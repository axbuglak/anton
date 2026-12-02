# ADR-0017: Web client scaffold and typed API client

- Status: Accepted
- Date: 2026-12-02

## Context

P2-06 adds the first client of the P2-05 HTTP API: a React and Vite app (`apps/web`) and a typed, framework-agnostic client package (`packages/api-client`). Chat UI is P2-07 and history is P2-08, so this PRD builds the shell, the client and the connection indicator only.

Constraints from earlier decisions apply (ADR-0014, ADR-0016):

- The server sends no CORS headers and checks Host, Origin and Fetch Metadata. A browser client must be same-origin: relative URLs through the Vite proxy in development, the server itself in production.
- Clients hold no credentials and no orchestration logic. DTOs and event schemas come from `@anton/shared`, never from server code.
- The event stream is a GET-only SSE route with `Last-Event-ID` replay, heartbeats every 15 s and JSON errors before the stream starts (`404 run_not_found`, `410 replay_gap`, `503 sse_capacity`).
- Future clients (mobile in P9, desktop) must be able to reuse the client package.

Everything the client receives is untrusted input, including the server's own responses: it is parsed before use.

## Decision

### Structure and boundaries

```mermaid
flowchart LR
  Web["apps/web (React, Vite)"] --> Client["packages/api-client"]
  Web --> Shared["packages/shared"]
  Client --> Shared
  Server["apps/server (composition root)"] --> Shared
  Contract["server contract test (real HTTP)"] -.->|exercises| Client
  Contract -.->|runs against| Server
```

- `packages/api-client` (`@anton/api-client`) has no dependency on React or on the DOM. Everything environmental is injected through `ClientOptions`: `baseUrl`, `fetch`, `requestTimeoutMs` (default 15,000), `random` (jitter), `setTimer` and `clearTimer`. Lint bans browser globals (`window`, `document`, `localStorage`, `sessionStorage`, `navigator`, `location`) in this package.
- `apps/web` uses `@anton/api-client` and `@anton/shared` only. It never imports `apps/server`, and `dangerouslySetInnerHTML` is banned by `no-restricted-syntax`.
- Factory: `createApiClient(options)` returns an `ApiClient` with `getHealth`, `listConversations`, `createConversation`, `getConversation`, `updateConversation`, `listMessages`, `sendMessage`, `cancelRun` and `streamRunEvents` (an `AsyncGenerator<AntonEvent>`).
- `packages/shared` gains `healthResponseSchema` so the health response is a shared contract like every other response.

### Client behavior

- Every response body is parsed with the shared strict schemas. A body that does not match is an error, never a cast.
- Non-GET requests always send `Content-Type: application/json` (the server accepts an empty body where none is needed, ADR-0016). Ids are validated client-side before a URL is built, so a bad id fails locally with `InvalidArgumentError`.
- Bounded reads: error bodies 16 KiB, JSON bodies 32 MiB, SSE line and frame 2 MiB. A body over the limit is an error, not a truncation.
- Typed errors, each with a fixed message and no echoed server text:

| Error                     | Meaning                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `ApiError`                | A valid error envelope (`status`, `code`, `requestId`, `fields?`)                      |
| `ReplayGapError`          | `410 replay_gap`: reload the conversation from the messages endpoint, then reattach    |
| `UnexpectedResponseError` | `no_error_envelope` (a non-2xx without the standard body) or `invalid_body`            |
| `NetworkError`            | The request failed or timed out before an answer                                       |
| `StreamAbandonedError`    | The reconnect budget is spent                                                          |
| `StreamProtocolError`     | The stream broke the contract (a gap in `seq` that one reconnect did not repair, etc.) |
| `InvalidArgumentError`    | A bad argument caught before any request                                               |

### SSE over `fetch`, not `EventSource`

The stream is read with `fetch` and a streaming body, with a pure incremental SSE parser. `EventSource` was rejected because:

- It cannot set `Last-Event-ID` itself on a fresh connection (only its own automatic reconnect sends it), so resume after a page reload needs a manual header.
- It cannot be aborted cleanly with a signal and gives no HTTP status or body on failure. The client must tell `404 run_not_found` (stop, reload) from `410 replay_gap` (reload messages) from `503` (retry), and a network error looks the same as all of them.
- Its built-in reconnect cannot be configured: backoff, a terminal stop for 4xx and a retry budget are ours to define.
- A future authentication header (P5-06) has one place to go (the shared request path). `EventSource` cannot send headers, which would push tokens into query strings, and ADR-0016 forbids that.

### Reconnect policy

| Rule                | Value                                                                                                                                                                                                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resume              | `Last-Event-ID` carries the last received `seq` (initial value is `afterSeq`, default 0)                                                                                                                                                                                                                         |
| Backoff             | Full jitter, base 500 ms, cap 15 s. A server `retry:` field is clamped to 250..30,000 ms                                                                                                                                                                                                                         |
| Budget              | 8 consecutive failed attempts end in `StreamAbandonedError`. A received event resets the count                                                                                                                                                                                                                   |
| Idle timeout        | 45 s without a byte (three missed 15 s heartbeats) counts as a failure                                                                                                                                                                                                                                           |
| Duplicates          | Events at or below the last `seq` are dropped                                                                                                                                                                                                                                                                    |
| Gap                 | A `seq` jump causes one immediate reconnect from the last good `seq`. A second gap is `StreamProtocolError`                                                                                                                                                                                                      |
| Unknown events      | An unknown event type or version is skipped, but its `seq` still advances, so a newer server does not stall an older client                                                                                                                                                                                      |
| Run id              | An event whose `runId` is not the requested run is a protocol error                                                                                                                                                                                                                                              |
| Retried statuses    | `503 sse_capacity`, `503 shutting_down`, and `502`, `503`, `504` without an error envelope (proxy answers while the backend restarts)                                                                                                                                                                            |
| Terminal statuses   | `404`, `410`, `400` and `403` stop at once. `410` becomes `ReplayGapError`                                                                                                                                                                                                                                       |
| Stream ends cleanly | The generator returns after the terminal run event                                                                                                                                                                                                                                                               |
| Resume past the end | An `afterSeq` at or after the terminal `seq` of a finished run gets no events: the server closes, and the client ends in `StreamAbandonedError` after the retry budget. Callers resume from the last `seq` they received, and a finished run is read from the messages endpoint (documented in the client tests) |

### Web shell

- Vite 8 with React 19: skip link, landmarks, a two-panel grid that collapses under 720 px (the main region is `inert` while the drawer is open), theme tokens as CSS variables, `prefers-reduced-motion` respected from the start, and an `ErrorBoundary` that shows fixed text and never the error message.
- `ApiProvider` creates one client from `VITE_ANTON_API_BASE_URL`. The variable is optional and non-secret. It must be empty or an absolute http(s) URL with no credentials, query, fragment or `/api/v1` suffix, and it must be same-origin with the page: a cross-origin URL cannot work because the server sends no CORS headers. Errors name the variable and never echo the value.
- Connection monitor (plain hooks, no data-fetching library): polls `/api/v1/health`. States are `connecting`, `connected` and `disconnected`, with the reasons `unreachable`, `forbidden` and `error`. Two consecutive failures mean disconnected. The interval is 5 s when connected and 2 s otherwise, each probe times out after 3 s, and `visibilitychange` and `online` trigger an immediate probe.
- Dev server: `127.0.0.1:5173` with `strictPort` (the server's default Origin allowlist lists exactly that port, ADR-0016). `/api/` is proxied with `changeOrigin: true` to `http://${ANTON_HOST}:${ANTON_PORT}` taken from the root `.env` or the shell, with the same loopback-only host rule as the server. `server.fs` allows only the web app, `packages/` and `node_modules`, and denies `storage` and SQLite files. Type-check output goes to `apps/web/.cache`, not `dist`, so it can never be served or published.
- Scripts: `pnpm dev` runs the backend and the web app in parallel, `dev:server` and `dev:web` run one each, `build` is `tsc -b tsconfig.build.json` then `vite build`. `dev:fake` stays server-only: run `pnpm dev:fake` and `pnpm dev:web` in two terminals to use the scripted fake model with the UI. `pnpm dev` starts the real server, which needs the gateway settings in `.env`, and `dev:fake` reads `MODEL_PROVIDER` and related values from `.env` too (a local environment quirk, not a design goal).
- **Production serving is not part of P2-06.** `pnpm build` produces `apps/web/dist`, but nothing serves it: `pnpm start` has no UI yet. Serving, the CSP and the security headers are P10-01 (see the requirement below).

### Dependencies

Exact pins, all MIT, none with install scripts, no `allowBuilds` change.

| Package                            | Version | Where          | Why                                                                 |
| ---------------------------------- | ------- | -------------- | ------------------------------------------------------------------- |
| `react`, `react-dom`               | 19.3.1  | `apps/web`     | The UI library chosen in spec §4.2                                  |
| `vite`                             | 8.3.8   | `apps/web` dev | Dev server, proxy and build. Already in the lockfile through Vitest |
| `@vitejs/plugin-react`             | 6.3.0   | `apps/web` dev | JSX transform and Fast Refresh                                      |
| `@types/react`, `@types/react-dom` | 19.3.0  | `apps/web` dev | Types for strict TypeScript                                         |
| `jsdom`                            | 31.0.1  | root dev       | DOM for component tests in Vitest                                   |
| `@testing-library/react`           | 16.3.3  | root dev       | Render and query components by role and text                        |
| `@testing-library/dom`             | 10.4.2  | root dev       | Peer of the React testing library                                   |
| `eslint-plugin-react-hooks`        | 7.1.1   | root dev       | `rules-of-hooks` and `exhaustive-deps` as errors                    |

### Tests and where they live

- `packages/api-client` unit tests: HTTP (`http/index.test.ts`), the SSE parser, backoff and stream tests with fixtures and fake timers, and the error classes.
- `apps/web` tests (jsdom project): shell, error boundary, connection monitor and indicator, provider and config parsing, dev proxy and `server.fs` helpers.
- The **contract test lives in `apps/server`** (`apps/server/src/api/api-client-contract.integration.test.ts`, 22 cases, real HTTP through the existing `ApiHarness`). The server is the composition root and the only package allowed to see both sides, so a client-to-server contract test belongs there. It catches drift between the shared schemas, the routes and the client without a mock in between.
- Vitest uses `test.projects` at the root: a `node` project and the `apps/web` project (jsdom).
- Real-browser rendering was not verified by this PRD's tests (jsdom only). The manual check (stop the backend, see the disconnected state, restart, see recovery) is pending.

## Alternatives

- **`EventSource`.** Rejected, see above.
- **TanStack Query.** Rejected for now: the shell has one health poll. Revisit in P2-08 when conversation lists need caching and invalidation.
- **A router.** Rejected: nothing to route yet. P2-08 adds `/c/:id`.
- **`@testing-library/user-event` and `jest-dom`.** Deferred to P2-07, where the composer needs real typing and key events.
- **`eslint-plugin-react` and `jsx-a11y`.** Rejected: their peer range stops at ESLint 9 and the repo is on ESLint 10. The XSS-relevant rule (`dangerouslySetInnerHTML`) is covered with `no-restricted-syntax`, and the hooks rules come from `eslint-plugin-react-hooks`.
- **Zod in `apps/web`.** Rejected: the client package parses responses with the shared schemas, so the web app does not need Zod itself.
- **`@fastify/static` now.** Rejected: production serving is P10-01 and needs the header policy below to be done together.
- **`happy-dom`.** Rejected in favor of jsdom: its history of sandbox-escape vulnerabilities is a bad fit for a project that renders model output.
- **`minimumReleaseAge` in pnpm.** Tried and rejected: it refuses 13 packages that are already in the lockfile.
- **The client in `apps/web`.** Rejected: mobile and desktop would copy it, and the framework-agnostic boundary is easier to keep as a package with its own lint rules.
- **Lenient parsing of responses and error codes.** Rejected for now (see the limitation below).

## Consequences

- The web app and the API client run against the real server contract in CI without a browser.
- A client on another origin does not work, by design.
- The shell is a development tool until P10-01: `pnpm start` serves the API only.
- `vite preview` serves on port 4173, which is not in the server's default Origin allowlist. Add it to `ANTON_ALLOWED_ORIGINS` for a preview check against a running backend, or use the dev server.

### Known limitations

- **React Native `fetch` has no streaming body.** A mobile client needs a streaming polyfill or a different transport (P9).
- **Strict parsing breaks older clients on additive server changes.** Response DTOs (`z.strictObject`) and the error `code` enum are parsed strictly, so a client built before a new field or a new error code fails with `invalid_body`. This is fine while server and web ship together. Decision deferred: revisit when the first non-web client appears (P9). ADR-0016 says DTO changes are additive, and this limitation is the other half of that rule.
- **No security headers exist anywhere yet.** See the security review.

### Security review (summary)

No critical or high findings. Fixed during review: the dev server's file scope (now restricted by `server.fs`) and type-check output being written into `dist`. Checked and clean: no secrets in `VITE_*`, no `dangerouslySetInnerHTML`, fixed error text in the boundary, bounded response sizes, ids validated before use in URLs, errors never echo server text. Dependency audit: `pnpm audit --prod` reports no known vulnerabilities. A full `pnpm audit` reports one pre-existing critical advisory: `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, Windows-only command injection), reachable only as a dev dependency of ESLint and already present in the previous lockfile. Bump it when ESLint allows.

### Requirement for P10-01 (recorded in that PRD)

Vite's dev server needs inline scripts, so a CSP cannot be applied there. When the server serves the built UI in production it must send:

```text
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

Only `index.html` and `assets/` from `apps/web/dist` may be copied or served. `frame-ancestors` matters before approval buttons arrive in Phase 5 (clickjacking). The production Origin policy must either serve the UI from the same origin as the API (preferred, no entry needed) or list the production origin in `ANTON_ALLOWED_ORIGINS`.

### Deferred, with the owner

| Item                                                                                   | Owner                   |
| -------------------------------------------------------------------------------------- | ----------------------- |
| `useRun` hook, composer, Markdown renderer with sanitizer, `user-event` and `jest-dom` | P2-07                   |
| Router (`/c/:id`), conversation list caching decision (query library or hooks)         | P2-08                   |
| Handling `410 replay_gap` and reattach through `activeRunId` in the UI                 | P2-07                   |
| Production serving, CSP and security headers, same-origin or allowlisted prod origin   | P10-01                  |
| Lenient parsing for older clients, streaming transport for React Native                | P9                      |
| Authentication header in the shared request path                                       | P5-06                   |
| Real-browser end-to-end tests                                                          | a later PRD (known gap) |
| `cross-spawn` bump                                                                     | when ESLint allows      |
