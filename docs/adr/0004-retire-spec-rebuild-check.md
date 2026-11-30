# ADR-0004: Retire the exact-rebuild check of the specification

- Status: Accepted
- Date: 2026-11-30

## Context

ADR-0002 split `SPECIFICATION.md` into `docs/00_README.md` and `docs/01..20`. To prove the split lost nothing, `pnpm docs:check` rebuilt the spec from those files and failed on any byte of difference. ADR-0002 also said the first PRD that edits a split file should retire that check, with an ADR.

P1-01 is that PRD. Its acceptance criteria require the provider contract to be documented in `docs/05_MODEL_PROVIDER_LAYER.md`, and any edit there fails the exact-rebuild check. CI runs `pnpm docs:check`, so the failure would block every later PRD that updates its docs.

## Decision

- Remove the byte-for-byte comparison from `infrastructure/scripts/check-docs.mjs`. It proved the split once, and from now on it can only reject legitimate edits.
- Keep the checks that still protect something: all 21 numbered docs files exist and are in the specification's documentation map, every ADR is listed in the ADR index, and relative Markdown links resolve.
- `docs/` is the only place to edit. `SPECIFICATION.md` stays as a frozen archive of the original, with its archive note, and is not deleted. Deleting it is a separate decision for the project owner.
- The split files stay in `.prettierignore` for now. Reformatting them is unrelated to this change.

## Alternatives

- **Keep the check and document the contract elsewhere:** `docs/05` would go stale, which breaks P1-01's acceptance criterion, and each later PRD would hit the same wall.
- **Regenerate `SPECIFICATION.md` from `docs/` on every change:** keeps a byte match, but turns an archive into a build artifact and adds a script nobody needs.
- **Delete `SPECIFICATION.md`:** the original is still useful for comparison, and git history is not a substitute for a file people can open.

## Consequences

- Nothing detects an accidental edit of a split file any more. Review and git history are the only protection.
- `SPECIFICATION.md` will drift from `docs/`, by design. Readers must treat `docs/` as the truth.
- The archive note in `SPECIFICATION.md` still says `docs:check` verifies the split rebuilds it. That sentence is now out of date and should be fixed when the file is next touched.
