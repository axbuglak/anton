# 11. Voice Mode and Animated Visual Assistant

## 11.1 Product behavior

Voice mode is a dedicated interface in which the user speaks to Anton and sees its response. Spoken TTS output is optional; the default experience can be voice input with visual/text answers.

It must use the same backend, agent runtime, memory and tools as ordinary chat.

## 11.2 Separation of concerns

Voice is a client capability and a speech-processing subsystem. It must not become a second agent runtime.

```text
Microphone
   │
   ▼
Audio capture / voice activity detection
   │
   ▼
Speech-to-text adapter
   │
   ▼
Normal Anton message API
   │
   ▼
Agent runtime
   │
   ▼
Streaming text + status events
   │
   ▼
Voice UI animation and displayed answer
```

## 11.3 Visual states

Define a finite state machine:
- `idle`
- `listening`
- `transcribing`
- `processing`
- `tool_activity`
- `responding`
- `error`
- `disconnected`

Transitions must be explicit. Do not infer state solely from animation timing.

## 11.4 Visual design direction

A distinctive central orb or abstract animated object is a suitable visual identity. It should feel calm, polished and responsive rather than distracting.

Potential behavior:
- Idle: slow breathing/pulsing.
- Listening: react to microphone amplitude.
- Processing: subtle rotation or layered pulse.
- Tool activity: a different pattern or small status label.
- Responding: animate in sync with response streaming.
- Error: restrained warning state.

Include:
- Clear microphone state.
- Clear mute/stop control.
- Text transcription of user speech.
- Text answer from assistant.
- Optional captions/subtitles.
- Reduced-motion setting.
- Accessible contrast and status labels.

## 11.5 Speech-to-text

Implement a provider interface rather than hardcoding one engine.

Possible options to evaluate:
- Cloud speech recognition.
- Local Whisper-based recognition.
- Home Assistant voice pipeline components for a later smart-home setup.

Measure:
- German accuracy.
- English accuracy.
- Ukrainian accuracy.
- Mixed-language accuracy.
- Latency.
- CPU/RAM on target hardware.
- Privacy implications.

Do not assume a model's language quality from marketing claims. Test with the user's own speech and environment.

## 11.6 Audio transport

Initial push-to-talk can record a short clip and submit it for transcription. This is simpler and more robust than always-on streaming.

Later options:
- Streaming audio over WebSocket/WebRTC.
- Voice activity detection.
- Wake word.
- Interruptions/barge-in.

Always-on microphone access must be explicit, visible and configurable.

## 11.7 TTS

TTS is optional. The user currently prefers visual answers. Keep TTS behind an adapter so it can be added or replaced later without affecting the agent runtime.

## 11.8 Voice acceptance criteria

- User can enter voice mode from the web app.
- Microphone permission is requested clearly.
- Push-to-talk captures and submits audio.
- Transcription is displayed.
- Request reaches the normal backend conversation path.
- Streaming answer appears.
- Animation state reflects actual backend/audio state.
- User can stop/cancel.
- Errors are understandable.
- Reduced-motion mode works.


---

