---
name: anton-prd-workflow
description: Runs the Anton build process one PRD at a time, from picking the next PRD to the completion report. Use when starting, continuing or finishing any implementation task in this repo, or when asked "what is next", "implement P2-04", or to review a phase gate.
---

# Anton PRD workflow

PRDs live in `docs/prds/`. The index `docs/prds/README.md` lists order, sizes and what is blocked on the user.

## Start a PRD

1. Read `CLAUDE.md`, `docs/prds/00-target-architecture.md` and the PRD file. Read the spec sections named under "Spec refs".
2. Check "Depends on". If a dependency is not done, stop and say so.
3. Check "Blocked on user" or "Needs from user". Ask for only what blocks safe work, and nothing already answered.
4. Inspect the repo and `git status` before creating files. Reuse what exists.
5. State the plan before coding: components, data flow, which package owns what. Name the trade-off if several designs fit.
6. Work on a branch named after the PRD, for example `p2-04-send-message`.

## Implement

- Do only this PRD's Scope. Anything in "Out of scope" belongs to a later PRD.
- Write tests alongside the code, starting with the acceptance criteria. Use the `tdd` skill for logic-heavy parts.
- Create a package or directory only when this PRD needs it.
- Add a dependency only with a reason: Node compatibility, maintenance, license, native binaries, and whether a few lines would do instead.
- Keep `main` runnable. Run `pnpm typecheck && pnpm lint && pnpm test` before finishing.

## Finish

- Tick the Tasks and Acceptance criteria honestly. Anything not verified stays unticked.
- Update docs touched by the change. Add an ADR for any significant decision or deviation.
- Report: what changed, files, tests run and results, deviations, open risks, exact next PRD.
- Do not claim a feature works unless a test or a manual run proved it. Say which one.

## Phase gates

A PRD marked "(phase N gate)" ends a phase. Before moving on: tests and typecheck green, security implications reviewed, README and docs updated, open decisions recorded, app still runs. Do not start the next phase with a known critical failure.

## When the spec and reality disagree

Do not silently deviate. Record an ADR in `docs/adr/` that says what changed and why, and tell the user.
