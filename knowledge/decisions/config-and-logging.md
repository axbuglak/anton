---
type: Decision
title: Config loading and log redaction
description: "Zod-validated immutable AppConfig built by a pure loadConfig(env), ANTON_ prefixed env names, and a pino logger behind a Logger interface with redaction."
tags: [config, logging, pino, zod, secrets]
generated: { by: agent/mcp, at: "2026-12-02T17:45:54Z" }
status: stable
---

Implemented in P0-02 under `apps/server/src/config/` and `apps/server/src/logging/`.

## Config
- `loadConfig(env)` is pure, returns a deep-frozen `AppConfig`, and is called once by the entry point. No global singleton and no module reads `process.env`.
- App settings use an `ANTON_` prefix (`ANTON_HOST`, `ANTON_PORT`, `ANTON_LOG_LEVEL`, `ANTON_DATABASE_PATH`, `ANTON_ALLOWED_ORIGINS`). Gateway variables keep the names from spec 5.6. Host defaults to `127.0.0.1`.
- `ANTON_HOST` (P2-05) must be `127.0.0.1`, `::1` or `localhost` until authentication exists (P5-06 relaxes it). Anything else is a `ConfigError` with a fixed message. This is stricter than the config PRD, a deliberate deviation recorded in ADR-0016. Docker (P10-01) needs a recorded extension: see decisions/conversation-http-api.
- `ANTON_ALLOWED_ORIGINS` (P2-05) is a comma-separated list of extra browser origins: exact `scheme://host[:port]`, http or https, no path or trailing slash, no wildcard, de-duplicated, at most 16. Blank uses the default: the Vite origins `http://localhost:5173` and `http://127.0.0.1:5173` in development, none in production and test. A bad entry is a `ConfigError` naming the variable, never the value. `AppConfig.allowedOrigins` feeds the access policy in `apps/server/src/app/access-policy.ts`.
- `ANTON_DATABASE_PATH` (P2-01) defaults to `storage/anton.sqlite`. A relative path resolves against the repository root, `:memory:` is allowed for tests.
- Blank values count as unset, because `.env.example` ships blank placeholders.
- `ConfigError` lists every invalid variable by name and problem. It never includes a value, because any variable may be a secret. Tests assert this.
- `.env` is loaded by Node's `--env-file-if-exists`, so there is no dotenv dependency.

## Logging
- `Logger` is an interface. pino sits behind one adapter, `createLogger`, and accepts a sink for tests.
- Redaction was reworked after the Phase 0 security review (ADR-0003). The finished JSON line is sanitized in `hooks.streamWrite`. Sensitive keys are matched ignoring case, dashes and underscores, at any depth up to 8. Known secret values (the gateway key from config) are masked inside any string, including errors, stacks and URLs. A line that cannot be parsed is dropped, not written. Each new credential must be added to `secretValues` via `loggerOptionsFor` in `start-server.ts`.
- Request logs (P2-05, Fastify's logger from `createPinoLogger`) serialize a request as method and path only: the path has no query string and is cut at 200 characters. No headers, Host or client address. The request id is logged as `requestId`.
- Output is JSON lines with level names and UTC ISO timestamps. `child()` carries request, run and correlation IDs.

# Related Concepts
- [Monorepo tooling choices](monorepo-tooling.md): the workspace this lives in
- [SQLite foundation on node:sqlite (P2-01)](sqlite-foundation.md): adds the database path setting
- [Conversation HTTP API, access policy and dev fake model (P2-05)](conversation-http-api.md): uses ANTON_ALLOWED_ORIGINS and the loopback-only host rule for its access guard.
