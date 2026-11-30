---
type: Decision
title: Specification split into docs/
description: "SPECIFICATION.md was split into docs/00_README.md and docs/01..20; docs/ is canonical and edited directly, and pnpm docs:check guards file presence, the ADR index and links."
tags: [docs, adr, specification, tooling]
generated: { by: agent/mcp, at: "2026-11-30T18:58:08Z" }
status: stable
---

Full records: `docs/adr/0002-docs-split.md` (the split, 2026-11-27) and `docs/adr/0004-retire-spec-rebuild-check.md` (retired the exact-rebuild check, 2026-11-30).

## What exists
- `docs/00_README.md` holds the spec's first 85 lines (title, blueprint README, decisions table, documentation map, agent rules). `docs/01_*.md` to `docs/20_*.md` hold sections 1 to 20. File names come from the spec's own documentation map.
- The split was verbatim when made (75,070 bytes). `docs/` is canonical and is edited directly from P1-01 onward.
- `SPECIFICATION.md` remains as a frozen archive with one note on top. It will drift from `docs/` by design. Deleting it is the project owner's decision.
- `docs/adr/` has `0000-template.md` (Context, Decision, Alternatives, Consequences, Date/Status) and `README.md` as the index.

## Guard
`pnpm docs:check` (also in CI) fails when a docs file is missing or unlisted in the documentation map, an ADR is missing from the index, or a relative link is broken. The byte-for-byte rebuild of the spec was retired by ADR-0004, because it rejected every legitimate docs edit. The split files are in `.prettierignore`.

## Known leftovers
- The archive note at the top of `SPECIFICATION.md` still says `docs:check` verifies the split rebuilds it. Fix the sentence when the file is next touched.

# Related Concepts
- [Monorepo tooling choices](monorepo-tooling.md): the workspace and CI this plugs into
