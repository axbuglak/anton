---
type: Decision
title: Voice mode scope
description: "Voice is a client capability using the normal conversation backend; push-to-talk first, visual answers, TTS off."
tags: [voice, stt, orb]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

Languages: German, English, Russian and Ukrainian (Ukrainian is best-effort and does not decide the engine choice). The evaluation must test Russian versus Ukrainian confusion and mixed-language speech.

## Rules
- Voice never becomes a second agent runtime. Flow: microphone, STT adapter, normal send-message API, streamed answer, orb animation.
- Voice UI states come from a pure state machine: idle, listening, transcribing, processing, tool_activity, responding, error, disconnected. Never infer state from animation timing.
- Push-to-talk first. Wake word and always-on listening are later and opt-in only.
- TTS is optional and off, behind an adapter.
- Audio is deleted right after transcription by default.
- The STT engine is chosen by measuring the user own speech, not marketing claims. The user still needs to provide sample recordings.
- Reduced-motion mode is required.

# Related Concepts
- [Bounded agent loop](../architecture/agent-loop.md): voice reuses the normal conversation and agent path
