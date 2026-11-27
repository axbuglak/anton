# ADR-0001: Monorepo tooling

- Status: Accepted
- Date: 2026-11-27

## Context

P0-01 needs a workspace where typecheck, lint, test and build run from the root. Lint must enforce the package dependency table in `docs/prds/00-target-architecture.md`. Versions were verified on 2026-11-27.

## Decision

- **Package manager:** pnpm 12.23.0, pinned in `packageManager`. Workspaces cover `apps/*`, `packages/*`, `integrations/*`. Dependency build scripts are blocked, and only `esbuild` is allowed.
- **Node:** 24 LTS (`.nvmrc` 24.22.3, `engines` `>=24 <25`). Node 26 is also LTS now, but 24 matches the development machine and is the safer target for native SQLite bindings later.
- **TypeScript:** 7.0.2 compiles (`tsc -b`). `typescript-eslint` 8.74 refuses to load against TypeScript 7, so the `typescript` package name is aliased to `@typescript/typescript6` (the 6.0 API, for the linter) and TypeScript 7 is installed as `typescript-7`. The `tsc` binary is the 7.0 one. Remove the alias once `typescript-eslint` supports TypeScript 7.1 or later.
- **Project references:** `tsc -b` with a `tsconfig.json` (includes tests, emits declarations only into `dist/.typecheck`) and a `tsconfig.build.json` (excludes tests, emits JavaScript into `dist`) per package. TypeScript 7 rejects `--noEmit` on referenced projects, which is why typecheck emits declarations.
- **Lint:** ESLint 10 with `typescript-eslint` strict type-checked rules, `eslint-plugin-boundaries` for the dependency table, and `eslint-plugin-import-x` `no-cycle`.
- **Tests:** Vitest 5.
- **Formatting:** Prettier.
- **Dev runner:** `tsx watch` for `pnpm dev`. `start` runs the built output with plain `node`.

### Lint settings that are easy to get wrong

Both rules load without errors and then enforce nothing unless these are set, so the config carries comments. Each was verified by adding a deliberate violation and checking that lint failed.

- `import-x` only parses `.js` files by default, so `no-cycle` skips TypeScript. `import-x/extensions` and `import-x/parsers` fix this.
- `eslint-plugin-boundaries` resolves imports through the legacy `import/resolver` setting, not `import-x/resolver-next`. Without it every dependency target is "unknown" and nothing is rejected. The config sets both.

## Alternatives

- **TypeScript 6.x only:** simpler, with no alias. Rejected because the project asked to try 7, and the alias costs one line.
- **dependency-cruiser for boundaries:** a second tool and config. Rejected in favour of one lint pass.
- **Biome instead of ESLint and Prettier:** faster, but it has no equivalent of the boundaries rules.
- **npm or yarn:** pnpm's strict `node_modules` catches undeclared imports and fits workspaces well.

## Consequences

- The TypeScript alias is a workaround that someone has to remove later.
- Boundary rules for packages that do not exist yet are already in the config, so later PRDs get enforcement without touching lint.
- A new tool that needs the TypeScript API will see 6.0, not 7.0.
