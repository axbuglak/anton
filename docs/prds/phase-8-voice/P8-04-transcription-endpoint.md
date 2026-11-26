# P8-04 — Transcription endpoint

**Phase:** 8 · **Depends on:** P8-03, P5-06 · **Size:** S

## Goal
Accept an audio clip, return its transcript, and let the client send the text through the normal message path.

## Scope
- `POST /api/v1/voice/transcribe` (multipart or raw audio): validates MIME type, size and duration limits, calls the STT adapter, returns `{ text, language }`.
- The endpoint only transcribes. The client then posts the text to the standard `POST /conversations/:id/messages`. This guarantees voice uses the same agent path (spec §11.2) with no second runtime.
- Retention: audio is deleted right after transcription by default. A config flag can keep it for a limited time, off by default.
- Rate limit and auth, as for every route.
- The transcript is shown to the user and can be edited or discarded before sending, as a setting (default: send automatically after a short confirmation window).

## Out of scope
Streaming transcription, TTS.

## Design
- The handler is thin. Temp files are written in a private directory with restrictive permissions and removed in a `finally` block.

## Tasks
- [ ] Route, validation, temp file handling, adapter call.
- [ ] Tests with the fake STT: oversize, wrong type, STT failure, temp file cleanup, auth required.

## Acceptance criteria
- A valid clip returns a transcript.
- No audio remains on disk after the request (tested).
- Errors are normalized and understandable.

## Verification
`curl` a sample clip, and inspect the temp directory afterwards.

Spec refs: §11.2, §11.6, §12.1, FR-008.
