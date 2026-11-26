# P8-05 — Animated orb component

**Phase:** 8 · **Depends on:** P8-01 · **Size:** M

## Goal
The calm, distinctive central visual of voice mode, driven only by the state machine and an amplitude value.

## Scope
- `Orb` component with props `{ state, amplitude, reducedMotion }`. A visual per state (spec §11.4): idle breathing, listening reacting to amplitude, processing with a subtle layered pulse or rotation, tool activity with a distinct pattern and label, responding in sync with streamed text, and a restrained error state.
- Implementation by CSS and canvas or SVG. Avoid a heavy 3D dependency unless the design needs it. Measure frame cost.
- Reduced motion (the OS preference and an in-app setting): a static or very gentle variant with the same state labels.
- Accessible: a text status label and `aria-live` updates for state changes. No meaning conveyed by color alone, and sufficient contrast.
- A preview page or Storybook-style route showing every state, so it can be reviewed without audio.

## Out of scope
Final brand design (iterate visually with the user after the first version).

## Design
- Pure presentational. No hooks into audio or the network.
- A small design-token file for colors and timings, so a restyle does not touch logic.

## Tasks
- [ ] Build the component and the preview route.
- [ ] Review each state with the user and adjust.
- [ ] Tests: renders each state, reduced-motion switches the variant, a label is present for each state.
- [ ] Performance check: stays smooth on the target browsers without high CPU when idle.

## Acceptance criteria
- Every state is visually distinct and labelled.
- Reduced-motion mode works.
- Idle CPU use is low (measured and recorded).

## Verification
Walk through the preview route in all states, with and without reduced motion.

Spec refs: §11.4, NFR-008.
