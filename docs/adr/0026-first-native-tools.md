# ADR-0026: First native tools and the tool contract helper

- Status: Accepted
- Date: 2026-12-07

## Context

P3-02 to P3-06 built the registry, pipeline, loop, context and discovery, but the production registry was empty, so no real run ever called a tool. P3-07 ships the first harmless tools to prove the path and to serve as the template for later ones. Spec 18.1 asks for a reusable tool contract test. `dev.echo` existed as a dev-only tool under `apps/server/src/dev`.

Not known: how a real model behaves with these tools. The real gateway has never run a tool round trip.

## Decision

- `system.get_time` (`apps/server/src/tools/get-time.ts`): optional IANA `timezone` (strict schema, an unknown zone is an input validation error), default UTC, returns `utc`, `timezone` and `local`. It reads time only from `ToolContext.clock`, so tests inject a fixed clock. Risk low, no permissions, 2 s timeout.
- `dev.echo` is renamed `system.echo` and moved to `apps/server/src/tools/system-echo.ts`. It fails closed: `createNativeToolRegistry(environment, { includeDevTools })` registers it only when the dev entry (`dev:fake`) passes `includeDevTools: true` AND the environment is `development` or `test`. `main.ts` never passes the flag, so an unset `NODE_ENV` (default `development`) cannot expose it. A structural test in `dev-code-isolation.test.ts` allows only `tools/native-tools.ts` (besides `dev/` and tests) to reference the tool. The scripted fake provider, `dev:fake` script, tests and docs use the new name.
- One function, `createNativeToolRegistry(environment)` in `apps/server/src/tools/native-tools.ts`, builds the registry for `main.ts` and `dev:fake`. It is the only place that registers tools.
- `search_tools` keeps its P3-06 wiring: the discovery setup registers it whenever another tool exists, so it exists in production now. The deterministic selector offers it with priority when tools are hidden by the cap and hides it while every tool fits. The essential list stays empty.
- The contract helper `toolContractChecks(tool, spec)` is exported from `packages/tool-registry`. It returns named async cases with no test-runner import, so any package can run them as `it` blocks. It checks metadata (risk, permissions, description, bounded timeout), invalid input rejection without echoing the value, refusal of forged input, plain JSON output within the cap, and the timeout bound. Timeout enforcement and error normalization stay tested in the pipeline (ADR-0022), because a tool alone cannot show them.
- The authoring guide is section 8.4.1 of `docs/08_TOOLS_AND_MCP.md`.

## Alternatives

- Keep `dev.echo` and add only `system.get_time`: rejected, the PRD names `system.echo` and one namespace is simpler.
- A separate `test-utils` package or a vitest-dependent helper: rejected, a plain function over the existing package needs no dependency and no config.
- Mark `search_tools` essential so it is always shown: rejected, the P3-06 all-fit rule keeps requests small, and with one real tool it would double the tool schemas for nothing. Revisit when real tools exist (P4).
- Use the system clock inside the tool: rejected, it cannot be tested without fake timers.

## Consequences

- Every production run now sends a `tools` key with `system.get_time`, so request shapes with tools reach the real gateway for the first time. This is unverified: a live check is pending (`docs/live-checks.md`).
- Later tool PRDs add one file, one test using the helper and one line in `native-tools.ts`.
- `system.echo` is reachable only from the dev entry point.
- The time answer depends on the server's ICU timezone data.
