# P8-06 — Voice mode screen

**Phase:** 8 · **Depends on:** P8-02, P8-04, P8-05, P5-04 · **Size:** M

## Goal
The complete voice experience in the web app: press to talk, see the transcript, watch the answer stream, stop at any time. This completes Phase 8.

## Scope
- A Voice route entered from the chat UI, using the same conversation (or a chosen one).
- Wiring: the microphone hook emits events, the reducer decides state, the orb renders. After recording: transcribe, show the transcript, post the text through the normal API, and subscribe to run events with `useRun`.
- Displays: the user's transcript, the streamed answer (with Markdown sanitizing as in chat), optional captions, a clear mute and stop control, and tool activity as a small status label.
- Approvals that arise during a voice run show the standard approval card. Voice never auto-approves anything.
- Cancel and interrupt: stop cancels the run through the existing cancel endpoint.
- Errors are understandable: permission denied, transcription failed, backend unreachable.
- Settings: reduced motion, auto-send versus confirm transcript, captions. TTS stays off and absent from the UI.

## Out of scope
TTS, wake word, continuous listening, streaming audio.

## Design
- The screen is composition only: hook, reducer, orb, `useRun`. No orchestration logic.

## Tasks
- [ ] Build the screen and the wiring.
- [ ] Component tests with mocked microphone, STT and run events (happy path, STT failure, cancel, disconnect, approval during a run).
- [ ] Add the Phase 8 manual checklist to the README.

## Acceptance criteria (phase 8 gate)
- Push-to-talk works and the transcription is displayed.
- The request goes through the normal conversation backend (verified in the conversation history).
- Visual states reflect real state, and reduced-motion works.
- The user can stop or cancel, and errors are clear.

## Verification
Manual: ask a question by voice in German, English and Ukrainian, interrupt one answer, and trigger an approval by voice.

Spec refs: §11.1, §11.8, §15 Phase 8.
