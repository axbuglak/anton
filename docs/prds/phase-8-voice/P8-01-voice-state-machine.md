# P8-01 — Voice state machine

**Phase:** 8 · **Depends on:** P2-07, P3-08 · **Size:** S

## Goal
A pure, tested state machine for voice mode, so the animation always reflects real state.

## Scope
- States (spec §11.3): `idle`, `listening`, `transcribing`, `processing`, `tool_activity`, `responding`, `error`, `disconnected`.
- Inputs: user actions (press, release, stop), audio events, transcription result or error, run events from SSE (`run.started`, `tool.started`, `assistant.delta`, `run.completed`, `run.failed`), connection changes.
- A transition table with explicit legal moves. Illegal inputs are ignored or lead to `error`, and are never guessed from timers.
- Lives in `packages/voice` as framework-free TypeScript, so the mobile and desktop clients can reuse it.

## Out of scope
Audio capture, UI.

## Design
- **State pattern** as a transition table plus a pure `reduce(state, input)` function.
- Derived view data (label, microphone state, reduced-motion hint) comes from a separate selector.

## Tasks
- [ ] Implement the reducer and the selector.
- [ ] Exhaustive tests over all (state, input) pairs, including interruption (the user presses while responding) and a disconnect in every state.

## Acceptance criteria
- Every state is reachable and has a way out.
- No transition depends on elapsed time.

## Verification
Unit tests only.

Spec refs: §11.3, §11.8.
