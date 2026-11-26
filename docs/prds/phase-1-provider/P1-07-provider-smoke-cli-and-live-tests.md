# P1-07 — Smoke CLI and opt-in live tests

**Phase:** 1 · **Depends on:** P1-04 (P1-05/06 for the full set) · **Size:** S

## Goal
Prove the first real Claude Sonnet request works through the gateway, repeatably, without putting secrets in CI.

## Scope
- `pnpm provider:ask "<prompt>"`: a small CLI that loads config, builds the configured provider, sends a prompt, and prints the answer, usage and latency. `--stream` prints deltas.
- Live conformance run gated by `ANTON_LIVE_TESTS=1`; skipped by default.
- Doc section: how to run the live checks safely.

## Out of scope
Any HTTP route. Persistence.

## Design
- The CLI is a thin consumer of the factory from P1-04, with no business logic.
- Live tests share the same conformance suite, so no duplicate assertions.

## Tasks
- [ ] Implement the CLI with the P0-02 config loader.
- [ ] Gate live tests by env flag and exclude them from default CI.
- [ ] Document the manual checklist.
- [ ] Update README and phase notes.

## Acceptance criteria (phase 1 gate)
- A real Sonnet request succeeds through the gateway.
- Streaming works, or its absence is recorded in the ADR.
- Errors and usage are normalized.
- Default `pnpm test` needs no network or secrets.
- `grep` shows no vendor SDK imports in `agent-runtime`, `domain` or `contracts`.

## Verification
Run the CLI with the real key once; confirm the output, and confirm no key appears in logs.

Spec refs: §5.8, §15 Phase 1, §16.7.
