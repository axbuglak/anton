# P0-02 — Config validation and structured logging

**Phase:** 0 · **Depends on:** P0-01 · **Size:** S

## Goal
Typed, validated configuration at startup and structured logs with secret redaction, so later modules never read `process.env` directly.

## Scope
- `apps/server/src/config/`: a Zod schema for env vars, parsed once into an immutable `AppConfig`.
- `.env.example` with placeholders only (spec §5.6 variables included but optional until P1).
- Pino logger factory with redaction paths (API keys, auth headers, cookies) and request/run/correlation IDs.
- Fail fast with a readable message listing every invalid variable. Never print secret values.

## Out of scope
Provider-specific config validation (P1-04). Secret stores beyond env vars.

## Design
- Config is built in `main.ts` and passed down (dependency injection). No global config singleton.
- Logger is injected as an interface (`Logger`), created by a factory.
- Prompts, note bodies and email bodies are never logged by default (NFR-005).

## Tasks
- [x] Define `loadConfig(env): AppConfig` as a pure function (testable).
- [x] Define the `createLogger(config)` factory with a redaction list.
- [x] Add `.env.example`.
- [x] Unit tests: malformed number, invalid enum and URL, defaults applied, blank values treated as unset, secrets absent from the error output. (No "missing required value" test: nothing is required until P1-04 makes the gateway settings mandatory.)
- [x] Unit test: a log call containing `apiKey` and `authorization` fields is redacted.

## Acceptance criteria
- [x] Starting with an invalid env exits non-zero with a clear message and no secret values.
- [x] Redaction test passes.
- [x] Server host defaults to `127.0.0.1`.

## Verification
Run the server with an empty env and with a bad `PORT`; read the output.

Spec refs: FR-009, NFR-004, NFR-005, §4.1, §9.8, §9.9.
