---
type: Decision
title: Specification split into docs/
description: "SPECIFICATION.md is split verbatim into docs/00_README.md and docs/01..20; docs/ is canonical and pnpm docs:check guards the split, ADR index and links."
tags: [docs, adr, specification, tooling]
generated: { by: agent/mcp, at: "2026-11-27T09:02:40Z" }
status: stable
---

Full record: `docs/adr/0002-docs-split.md` (ADR-0002, 2026-11-27).

## What exists
- `docs/00_README.md` holds the spec's first 85 lines (title, blueprint README, decisions table, documentation map, agent rules). `docs/01_*.md` to `docs/20_*.md` hold sections 1 to 20. File names come from the spec's own documentation map.
- The split is verbatim: the files joined in order equal the original byte for byte (75,070 bytes). The `---` rules stay at the end of the previous file.
- `SPECIFICATION.md` remains as the archived original with one note on top. `docs/` is canonical.
- `docs/adr/` has `0000-template.md` (Context, Decision, Alternatives, Consequences, Date/Status) and `README.md` as the index.
- `docs/17_OPEN_DECISIONS.md` already contains the IBM gateway questions, so nothing was seeded.

## Guard
`pnpm docs:check` (also in CI) fails when the split stops rebuilding the spec, a docs file is missing or unlisted, an ADR is missing from the index, or a relative link is broken. The split files are in `.prettierignore`.

## Future work
Once someone edits a `docs/NN_*.md` file, the rebuild check fails against the archived spec. The first PRD that does so must retire that check and the archived original together, with an ADR.

# Related Concepts
- [Monorepo tooling choices](monorepo-tooling.md): the workspace and CI this plugs into
