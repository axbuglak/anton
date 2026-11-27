# P0-01 — Monorepo and tooling

**Phase:** 0 · **Depends on:** — · **Size:** M

## Goal
A clean pnpm workspace where typecheck, lint, test and build run from the root, so every later PRD has a stable base.

## Scope
- pnpm workspace with `apps/*`, `packages/*`, `integrations/*`.
- Shared strict `tsconfig.base.json` (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- ESLint (incl. import-cycle rule), Prettier, Vitest.
- Root scripts: `dev`, `test`, `typecheck`, `lint`, `build`, `start`.
- `.gitignore` (data/, .env, node_modules, dist), `.nvmrc` with a current Node LTS.
- Empty package skeletons with only a `package.json` and `src/index.ts`: `apps/server`, `packages/shared`.
- The directory layout and dependency rules follow [00-target-architecture.md](../00-target-architecture.md). Create a directory only when the PRD that needs it arrives.

## Out of scope
Other packages (created by the PRD that first needs them). Docker. CI beyond a simple workflow file.

## Design
- Create a package only when it represents a real boundary (spec §19).
- Packages use TypeScript project references so `typecheck` is incremental.
- Boundary rules enforced by lint (for example `eslint-plugin-boundaries`), taken from the dependency table in the architecture doc: `domain` imports nothing from other packages; no cycles.

## Tasks
- [x] Verify the current Node LTS and pnpm versions; pin them (`packageManager`, `.nvmrc`).
- [x] Add workspace config, base tsconfig, ESLint, Prettier, Vitest.
- [x] Add root scripts and a trivial passing test in `packages/shared`.
- [x] Add `.gitignore` and `README.md` dev instructions.
- [x] Write ADR-0001 (pnpm + Vitest + ESLint choices).

## Acceptance criteria
- [x] Fresh clone (node_modules and dist deleted, frozen-lockfile reinstall): `pnpm install && pnpm typecheck && pnpm lint && pnpm test` all pass.
- [x] No secrets or `.env` committed.
- [x] Import-cycle lint rule fails on a deliberately introduced cycle (checked once, then reverted).

## Verification
Delete `node_modules`, reinstall, run all root scripts.

Spec refs: §4.1, §14.1, §15 Phase 0, §19.
