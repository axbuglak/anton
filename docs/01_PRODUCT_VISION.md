# 1. Product Vision

## 1.1 What Anton is

Anton is a personal AI assistant that runs on hardware controlled by its owner. It communicates with one or more language models through configurable provider adapters, while retaining its own application-level identity, memory, tools, integrations, policies and persistent state.

The first configuration uses Claude Sonnet through an IBM gateway. This is an initial deployment choice, not a permanent architectural dependency.

The assistant should become a useful interface to the user's digital life and, later, selected physical environment. It should answer questions, retrieve personal knowledge, work with files, use integrations, perform approved actions, run scheduled jobs and communicate through multiple clients.

## 1.2 Product principles

1. **AI agnostic:** A model provider can be changed without rewriting the application.
2. **Self-hosted first:** The application and personal operational data run locally or on the user's own Linux host. The external model gateway remains a deliberate external dependency.
3. **One assistant, many interfaces:** Web, mobile, desktop and voice are clients of the same backend.
4. **Persistent memory:** Conversations, user-approved memories, task state and audit history survive restarts.
5. **Human control:** The assistant must not silently perform consequential actions.
6. **Extensible:** New tools and integrations should be addable without changing the agent runtime.
7. **Understandable:** Prefer a small number of components and clear module boundaries.
8. **Incremental:** Deliver a working assistant early and expand it safely.
9. **Portable:** Develop on macOS and later deploy to Linux without platform-specific assumptions in the core.
10. **Privacy-conscious:** Minimize what is sent to external providers and make data flows explicit.

## 1.3 Intended user experience

### Web first

The first product interface is a responsive web application. It should provide:
- Chat with streaming responses.
- Conversation list and history.
- New conversation and conversation management.
- Clear display of tool activity.
- Approval prompts for actions requiring confirmation.
- Settings for model/provider and assistant behavior, subject to safe configuration.
- A basic memory/knowledge search view.
- A clear connection and error state.

### Future mobile client

A dedicated mobile app should reuse the backend and support:
- Chat and streaming.
- Push notifications.
- Microphone input.
- Approvals.
- Attachments and file handoff where appropriate.
- Secure authentication to the user's private server.

### Future macOS client

A native-feeling macOS app should initially reuse the web UI where practical, for example by packaging it with a desktop shell. Native features can be added later:
- Menu-bar access.
- Global shortcut.
- Notifications.
- Microphone and audio-device integration.
- Local file selection and drag-and-drop.

### Future voice mode

Voice mode is a dedicated visual experience, not merely a microphone button inside chat.

The user speaks; the assistant processes the request; the interface displays the assistant's answer. The interface should have animated states:
- Idle.
- Listening.
- Processing.
- Using tools.
- Responding.
- Error / disconnected.

The initial voice experience may be push-to-talk. Continuous listening and wake-word activation are later features and must be opt-in.

The user has expressed a preference for visual answers on screen rather than requiring spoken TTS responses. TTS may be an optional future capability, not a core assumption.

## 1.4 Non-goals for the first release

Do not build these in the initial milestone:
- Multi-tenant SaaS.
- Public user registration.
- Kubernetes or distributed microservices.
- A custom foundation model.
- A complex autonomous multi-agent society.
- Unrestricted computer control or shell access.
- Full email sending, purchases or destructive automation without approvals.
- Native iOS and macOS apps before the web experience works.
- Always-on wake-word listening.
- A dedicated vector database before measurements justify it.

## 1.5 Definition of success

The first useful release is successful when the user can:
1. Run the backend and web client locally on a Mac.
2. Configure the IBM gateway without hardcoding secrets.
3. Chat with Claude Sonnet through a provider adapter.
4. Receive streaming answers.
5. Preserve conversations after restart.
6. Use a small set of safe tools.
7. Search and read an Obsidian vault.
8. Understand when tools are being used.
9. Require approval for sensitive actions.
10. Run automated tests and reproduce the development environment.


---

