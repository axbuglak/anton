---
type: Decision
title: Monorepo tooling choices
description: "pnpm workspace, Node 24 LTS, TypeScript 7 compiler with a TS6 API alias for the linter, ESLint boundaries and no-cycle rules, Vitest."
tags: [tooling, pnpm, typescript, eslint, lint]
generated: { by: agent/mcp, at: "2026-12-02T18:55:36Z" }
status: stable
---

Full record: `docs/adr/0001-tooling.md` (ADR-0001, 2026-11-27). Web additions: `docs/adr/0017-web-client-and-api-client.md`.

## Choices
- pnpm 12 workspace (`apps/*`, `packages/*`, `integrations/*`). Dependency build scripts are blocked except esbuild.
- Node 24 LTS (`.nvmrc`), not 26, to match the dev machine. Since P2-01 the engine range is `>=24.15 <25` because the database layer uses the built-in `node:sqlite` (ADR-0012), not a native addon.
- TypeScript 7 compiles with `tsc -b`. typescript-eslint does not support TS 7, so `typescript` is aliased to `@typescript/typescript6` for the linter and TS 7 is installed as `typescript-7`. Remove the alias when typescript-eslint supports TS 7.1 or later.
- Per package: `tsconfig.json` (includes tests, declarations only) for typecheck and lint, `tsconfig.build.json` (excludes tests) for build. TS 7 rejects `--noEmit` on referenced projects.
- Lint enforces the dependency table with eslint-plugin-boundaries and cycles with eslint-plugin-import-x.

## Web tooling (P2-06)
- Vitest root config uses `test.projects`: a `node` project (everything except apps/web) and the `apps/web` project in jsdom.
- Scripts: `pnpm dev` runs backend and web in parallel, `dev:server`, `dev:web`, `dev:fake` (server only), and `build` is the tsc build followed by `vite build`.
- ESLint adds eslint-plugin-react-hooks (rules-of-hooks and exhaustive-deps as errors), bans `dangerouslySetInnerHTML` with no-restricted-syntax, and bans browser globals in packages/api-client. eslint-plugin-react and jsx-a11y were rejected: their peer range stops at ESLint 9.
- The web type-check output goes to apps/web/.cache, not dist. The boundaries and import-x rules also cover .tsx files.

## Pitfall
Both lint rules load cleanly and enforce nothing unless configured. import-x needs `import-x/extensions` and `import-x/parsers` for TypeScript, and boundaries reads the legacy `import/resolver` setting. Always prove them with a deliberate violation after changing lint config.

# Related Concepts
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): the table these rules enforce
- [Web client scaffold and typed API client (P2-06)](../decisions/web-client-and-api-client.md): adds the web app, the Vitest projects and the React lint rules.
