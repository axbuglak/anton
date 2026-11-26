# P8-02 — Push-to-talk audio capture

**Phase:** 8 · **Depends on:** P8-01 · **Size:** M

## Goal
Record a short clip in the browser on a clear user action, with permission handling and an amplitude signal for the animation.

## Scope
- A `useMicrophone` hook over `getUserMedia` and `MediaRecorder`: request permission with a clear explanation, handle denied, no device, and device changes.
- Hold-to-talk (pointer and keyboard, for example Space) and click-to-toggle. A visible recording indicator and a hard maximum clip length.
- An amplitude stream from an `AnalyserNode` for the orb.
- Pick a supported MIME type (Safari, Chrome and Firefox differ) and report it with the clip.
- The microphone stream is released immediately after recording. There is no always-on listening (spec §11.6).
- Audio stays in memory by default. Nothing is stored on the server unless the retention policy says so (P8-04).

## Out of scope
Streaming audio, voice activity detection, wake word (later and opt-in).

## Design
- Capture is isolated from the state machine. The hook emits events (`started`, `amplitude`, `stopped(clip)`, `error`) that the screen maps to reducer inputs.

## Tasks
- [ ] Hook with a mockable media layer.
- [ ] Tests: permission denied, no device, max length, release on stop and on unmount.
- [ ] Manual test in Chrome, Safari and Firefox on the Mac.

## Acceptance criteria
- Microphone permission is requested clearly.
- Recording starts and stops only on user action.
- Tracks are always stopped afterwards (verified by the browser's mic indicator going off).

## Verification
Manual checks in the three browsers.

Spec refs: §11.6, §11.8.
