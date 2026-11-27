# Anton

Personal, self-hosted, AI-provider-agnostic assistant. One backend, many clients. See `CLAUDE.md` for the rules and `docs/prds/README.md` for the build plan.

Status: early build. Only the monorepo tooling exists so far (P0-01).

## Requirements

- Node.js 24 LTS (`.nvmrc` pins the exact version)
- pnpm (version pinned by `packageManager` in `package.json`; enable it with `corepack enable`)

## Commands

| Command          | What it does                                                    |
| ---------------- | --------------------------------------------------------------- |
| `pnpm install`   | Install dependencies                                            |
| `pnpm typecheck` | Type-check all packages, including tests                        |
| `pnpm lint`      | ESLint, including import-cycle and package boundary rules       |
| `pnpm test`      | Run Vitest                                                      |
| `pnpm build`     | Compile to `dist/` (tests excluded)                             |
| `pnpm dev`       | Run the server with file watching                               |
| `pnpm start`     | Run the built server                                            |
| `pnpm format`    | Format with Prettier (`format:check` verifies without changing) |

## Layout

Packages are created by the PRD that first needs them. The target layout and the import rules that lint enforces are in `docs/prds/00-target-architecture.md`.

## Tooling notes

- TypeScript 7 is the compiler (`tsc`). `typescript-eslint` does not support it yet, so the `typescript` package is aliased to `@typescript/typescript6` for the linter, and TypeScript 7 is installed as `typescript-7`. See `docs/adr/0001-tooling.md`.
- Dependency build scripts are blocked by default. Only `esbuild` is allowed (`allowBuilds` in `pnpm-workspace.yaml`).
- Secrets live in a local, gitignored `.env`. Never commit one.
