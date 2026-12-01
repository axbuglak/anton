# 17. Open Decisions and Validation

This document distinguishes confirmed decisions from items that require verification.

## 17.1 Confirmed

- The project is a personal self-hosted assistant.
- It must be AI-provider-agnostic.
- First model: Claude Sonnet through an IBM gateway.
- First development host: user's MacBook.
- Later host: Linux, likely mini-PC or possibly Raspberry Pi.
- First interface: web application.
- Future interfaces: mobile, macOS and dedicated visual voice mode.
- Voice mode should accept speech and display answers with animations; spoken TTS is not required initially.
- TypeScript/Node.js is the preferred implementation ecosystem.
- Obsidian is intended as the personal knowledge base.
- SQLite is the initial operational database.
- Native tools and MCP should coexist.

## 17.2 Blocking or important questions

### IBM gateway

Answered by the probe on 2026-12-01. See [ADR-0007](adr/0007-ibm-gateway-contract.md).
- Product: a LiteLLM proxy in front of AWS Bedrock. The IBM product name is not shown by the gateway and is not needed.
- Base URL and protocol: `https://api.servicesessentials.ibm.com/`, OpenAI Chat Completions (`/v1/chat/completions`). The Anthropic Messages path also works.
- Authentication: `Authorization: Bearer <key>`, key starts with `sk-`.
- Model ID for Claude Sonnet: `claude-sonnet-5-5`.
- Streaming, tool calling, parallel tool calls, structured output, image input: all verified on the OpenAI-style path.

Still open (plan in the ADR):
- Rate limits, `retry-after` format and the key's budget.
- Usage in streams.
- Data retention and processing policy.
- Tool names with dots, and structured output on nested schemas.

### Authentication and access
- Will the first web UI be strictly localhost-only?
- Is remote access needed during Mac development?
- Which private network solution will be used later?

### Obsidian
- Exact vault location?
- Which folders are readable?
- Which folders may be written?
- Should note creation be automatic for selected categories or always confirmed?

### Voice
- Which languages must work first (German, English, Ukrainian or others)?
- Push-to-talk initially?
- Browser-based voice first, or desktop-native microphone access?
- Should TTS remain disabled by default?

### Hardware
- Raspberry Pi model or mini-PC not selected.
- Measure local OCR/embedding/STT workloads before buying.
- Do not assume the model itself will run locally; first inference is through IBM gateway.

### Mobile and desktop
- React Native/Expo is a candidate for mobile.
- Tauri is a candidate for macOS.
- Revisit only after web API and UX stabilize.

## 17.3 Validation tasks

- ~~Verify the IBM gateway's official API contract.~~ Done by probe, ADR-0007. No official documentation was supplied.
- ~~Test Claude Sonnet tool calling and streaming through the gateway.~~ Done by probe, ADR-0007. Dotted tool names and stream usage are still to verify (P1-05, P1-06).
- Benchmark SQLite FTS5 and selected Node binding on macOS and Linux.
- Test Obsidian file access and file watcher behavior.
- Evaluate multilingual local embeddings on representative notes.
- Compare local speech-to-text options using real speech.
- Benchmark eventual mini-PC/Raspberry Pi candidates.
- Test backup and restore.

## 17.4 Decision rule

When uncertain, choose the simplest reversible option. Record the decision and avoid premature commitment to infrastructure.


---

