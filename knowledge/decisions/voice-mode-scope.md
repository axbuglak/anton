---
type: Decision
title: Voice mode scope
description: "Voice is a client capability using the normal conversation backend; push-to-talk first, visual answers, TTS off."
tags: [voice, stt, orb]
generated: { by: agent/cli, at: "2026-12-11T08:35:14Z" }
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

## Deferred by the user
All of Phase 8 (P8-01 to P8-06) is deferred by user decision on 2026-12-10: no voice work, and no voice in the mobile PWA or the macOS shell. The rules above stay as the design if voice is resumed.

# Related Concepts
- [Bounded agent loop](../architecture/agent-loop.md): voice reuses the normal conversation and agent path
