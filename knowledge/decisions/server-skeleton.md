---
type: Decision
title: "Server skeleton, request IDs and error shape"
description: "Fastify app built by buildApp(deps) with a thin health route, safe request IDs, one JSON error shape, and graceful shutdown wired in main.ts."
tags: [server, fastify, health, errors, shutdown]
generated: { by: agent/mcp, at: "2026-11-27T08:44:49Z" }
status: stable
---

Implemented in P0-03 under `apps/server/src/`.

## Structure
- `main.ts` is the composition root: it loads config, creates the logger, builds the app, installs shutdown handlers and listens. Nothing else wires concrete implementations.
- `buildApp(deps)` returns a Fastify instance without listening, so tests use `app.inject`. Dependencies are the pino logger instance, the version and a clock.
- Routes live in `api/` and stay thin. `GET /api/v1/health` returns `{ status, version, uptimeSeconds }` and nothing about config or the host.

## Request IDs
- IDs are `req_` plus a ULID. A caller-supplied `x-request-id` is reused only if it matches `[A-Za-z0-9_-]{1,64}`. Anything else is replaced, never sanitized, because the ID lands in every log line and a response header.
- Every response, errors included, carries `x-request-id`. Every log line for the request carries `requestId`.

## Errors
- One shape: `{ error: { code, message, requestId } }`, including unknown routes.
- Client errors (4xx) keep their status and get a stable code. Everything else becomes a 500 with the fixed message "Internal server error". The real error is logged, never sent.

## Shutdown
- The first SIGINT or SIGTERM closes the server, waits for in-flight requests, then exits 0. A stuck close is cut off after 10 seconds with exit 1. Listeners use `once`, so a second Ctrl-C kills the process.

## Notes
- Fastify 5.12 deprecates `requestIdLogLabel`. Use `new LogController({ requestIdLogLabel })` from `fastify` instead.
- `createPinoLogger` exposes the raw pino instance for Fastify only. Redaction is configured there, so it cannot drift from the app logger.
- The ULID helper lives in `apps/server/src/ids/`. Move it to `domain` when P1-01 creates that package.

# Related Concepts
- [Config loading and log redaction](config-and-logging.md): the logger and config this builds on
