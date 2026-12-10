# ADR-0043: Security test suite and its required-cases manifest

- Status: Accepted
- Date: 2026-12-10

## Context

P5-07 is the Phase 5 gate: one named suite that proves the spec 18.2 security cases and the five gate criteria. A suite that can be skipped, shrunk or renamed away would pass while proving nothing, and the cases attack boundaries that live in different packages, so they need one composition and one place to find them.

## Decision

- **Layout.** `apps/server/src/security/` holds one `*.security.test.ts` file per theme (vault paths, tool gate, approval binding, injection, secrets, unauthorized client, policy immutability, duplicate execution, Phase 5 gate) plus `*.test-support.ts` helpers: a scripted malicious model on top of `FakeProvider`, a rig that reuses the real approval composition, and a direct tool caller. The files match the default vitest include, so `pnpm test` runs them. `pnpm test:security` runs the directory alone, and `pnpm exec vitest run security` filters by name.
- **Attack in the title, boundary in the message.** Each test title states the attack ("model adds approved to the arguments") and each assertion message names the boundary that broke ("boundary broken: ...").
- **Real composition.** The injection, approval, resume and audit cases run the real engine, approval service, pipeline, loop and a temp SQLite file; only the model is scripted. Auth cases use the real HTTP app. Nothing under test is mocked.
- **Required-cases manifest.** `required-cases.ts` maps each Phase 5 gate criterion and each pre-MCP spec 18.2 bullet to a title fragment in a named file. `required-cases.security.test.ts` fails when a fragment is gone, when any file in the directory contains a skip, todo, only, fails, runIf, skipIf or concurrent marker, or when a gate criterion has no entry. Removing or renaming a case therefore needs an edit to the manifest, which a reviewer sees.
- **Tool allowlist.** The production tool catalog is compared with a reviewed list (id, risk, permissions). A new tool fails the suite until it is added to that list, which forces a review for access to policy, approvals, sessions and audit.
- **Out of scope.** MCP cases (P6-03) and duplicate job delivery (P7-03) join the manifest in those PRDs.

## Alternatives

- A separate vitest project or CI job: rejected, the default run is the gate and a second entry point is one more thing to forget.
- Scanning for skips with a lint rule: rejected, a test that reads the directory also covers files lint does not parse as tests and runs wherever the suite runs.
- Snapshot of all test names: rejected, it fails on every harmless rename and gets regenerated without thought.

## Consequences

- The manifest is a second place to edit when a case is renamed. That friction is intended.
- The suite is mock and fake verified only. The real gateway, a real browser and a real phone are not part of it (see `docs/security-review-phase-5.md` and `docs/live-checks.md`).
- The log sanitizer masks configured values and credential key names, not an arbitrary key-shaped string typed into a URL path. The suite documents this limit instead of hiding it.
