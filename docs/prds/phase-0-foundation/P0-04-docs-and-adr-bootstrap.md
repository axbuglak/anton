# P0-04 — Docs split and ADR bootstrap

**Phase:** 0 · **Depends on:** P0-01 · **Size:** S

## Goal
Turn the single `SPECIFICATION.md` into the documentation set it describes, and set up decision records, so docs can be updated per PRD.

## Scope
- Split `SPECIFICATION.md` into `docs/01_PRODUCT_VISION.md` … `docs/20_GLOSSARY.md` following the spec's documentation map. Content is moved verbatim, not rewritten.
- Keep a short root `README.md` (purpose, setup, links to docs and `docs/prds/`).
- `docs/adr/0000-template.md` and an ADR index.
- `docs/17_OPEN_DECISIONS.md` seeded with the IBM gateway questions.

## Out of scope
Rewriting spec content. Generating OpenAPI (later).

## Design
- `SPECIFICATION.md` stays as the archived source. Add a header note saying `docs/` is canonical after the split.
- ADR template: Context, Decision, Alternatives, Consequences, Date/Status.

## Tasks
- [ ] Split by top-level heading, preserving section numbers.
- [ ] Verify with a diff or script that no line of the spec is lost.
- [ ] Add the ADR template and index; retro-file ADR-0001 if P0-01 is done.
- [ ] Add a link checker to lint (or a simple script).

## Acceptance criteria
- Every spec section appears in exactly one `docs/NN_*.md`.
- No broken relative links.
- `docs/adr/` exists with the template.

## Verification
Concatenate the split docs and compare against the original, ignoring the added headers.

Spec refs: Documentation map, §16.9, §17.
