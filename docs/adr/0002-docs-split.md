# ADR-0002: Split the specification into docs/

- Status: Accepted
- Date: 2026-11-27

## Context

`SPECIFICATION.md` is one 2354-line file. Its own documentation map lists 20 files, `docs/01_PRODUCT_VISION.md` to `docs/20_GLOSSARY.md`, so that each PRD can update the part it changes. P0-04 asked for the split, moved verbatim with no line lost.

The first 85 lines are not part of any numbered section: a title, the "Project Blueprint" README, the current-decisions table, the documentation map and the rules for the coding agent.

## Decision

- The spec is cut at each top-level `# N. ` heading by `infrastructure/scripts/split-spec.mjs`. File names come from the spec's documentation map, parsed at run time, so a name cannot be mistyped.
- The 85-line preamble goes to `docs/00_README.md`, because the map itself says "Read this README". It is not the project `README.md` at the repository root.
- Content is verbatim. The `---` rules between sections stay at the end of the previous file, so the files joined in order equal the original byte for byte. This was checked with the script and independently with `cat | diff` (75,070 bytes both sides).
- `docs/` is canonical from now on. `SPECIFICATION.md` stays as the original, with one archive note on top. Both scripts strip that note before comparing.
- `docs/17_OPEN_DECISIONS.md` already contains the IBM gateway questions (section 17.2), so no separate seeding was done. Seeding would have duplicated or altered verbatim text.
- `pnpm docs:check` (also in CI) fails if the files stop rebuilding the spec, if a `docs/NN_*.md` file is missing or unlisted, if an ADR is missing from the ADR index, or if a relative Markdown link in `docs/` or the root README is broken. Each was verified with a deliberate fault.
- The split files are in `.prettierignore`, since reformatting would change the verbatim content.

## Alternatives

- **Split by hand:** error-prone and not repeatable. A script plus a check keeps the guarantee.
- **Rewrite sections while splitting:** rejected by the PRD, and it would make "nothing was lost" impossible to verify.
- **A Markdown link-check dependency:** more tooling for one small rule. The spec has no Markdown links, and the repo's links are plain relative file paths.
- **Delete `SPECIFICATION.md`:** it is the verifiable original, and the check needs it.

## Consequences

- From now on, edit `docs/NN_*.md`. Once someone does, `docs:check` fails against the archived spec by design. The first PRD that edits a split file should retire the rebuild check and the archived original together, with an ADR. Until then the check protects the split from accidental edits.
- The scripts are plain `.mjs` under `infrastructure/scripts/`, linted without type information and with only `console` and `process` declared as globals.
- Links inside code fences are ignored by the checker, because docs show example links there.
- Anchors (`file.md#section`) are not checked, only that the file exists.
