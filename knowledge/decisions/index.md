# Decisions
* [Provider-agnostic model layer](provider-agnostic-models.md) - The runtime depends on a small ModelProvider contract; vendor shapes stay inside adapters.
* [SQLite for operations, Obsidian for knowledge](sqlite-and-obsidian-storage.md) - SQLite holds operational state; the Obsidian vault is the human-readable source of truth and is never the operational database.
* [Obsidian vault access policy](obsidian-vault-policy.md) - Read the whole vault except excluded folders; write only inside Anton/ and never touch user notes.
* [Brave Search API for web search](brave-web-search.md) - Web search uses the Brave Search API behind a SearchProvider interface; Google was rejected.
* [Voice mode scope](voice-mode-scope.md) - Voice is a client capability using the normal conversation backend; push-to-talk first, visual answers, TTS off.
* [Deployment targets and remote access](deployment-targets.md) - Develop on the Mac, deploy later to Linux via Docker Compose, reach it over a private network only.
* [Monorepo tooling choices](monorepo-tooling.md) - pnpm workspace, Node 24 LTS, TypeScript 7 compiler with a TS6 API alias for the linter, ESLint boundaries and no-cycle rules, Vitest.
* [Config loading and log redaction](config-and-logging.md) - Zod-validated immutable AppConfig built by a pure loadConfig(env), ANTON_ prefixed env names, and a pino logger behind a Logger interface with redaction.
* [Server skeleton, request IDs and error shape](server-skeleton.md) - Fastify app built by buildApp(deps) with a thin health route, safe request IDs, one JSON error shape, and graceful shutdown wired in main.ts.
* [Specification split into docs/](docs-split.md) - SPECIFICATION.md was split into docs/00_README.md and docs/01..20; docs/ is canonical and edited directly, and pnpm docs:check guards file presence, the ADR index and links.
* [Gateway adapter family: OpenAI Chat Completions](gateway-adapter-family.md) - One adapter on the OpenAI Chat Completions protocol serves the IBM gateway, because it verified every capability.
* [IBM gateway adapter: text and errors (P1-04)](gateway-adapter-text-and-errors.md) - The IBM adapter is a pure-mapper Adapter with an injected HttpClient, bounded retry that never retries timeouts, capabilities reported false until mapped, and no upstream body in any error.
* [IBM gateway adapter: streaming and cancellation (P1-05)](gateway-adapter-streaming.md) - Streaming is a pull-based SSE reader with one terminal event, an idle limit equal to IBM_GATEWAY_TIMEOUT_MS plus a 10 minute total limit, retry only before the headers, and no stream usage because stream_options is not sent.
* [IBM gateway adapter: tool calling and structured output (P1-06)](gateway-adapter-tool-calling.md) - Tool names always encode dots through a per-request table, tool arguments are parsed with caps and bad JSON is a typed error, streamed complete calls are released at [DONE], and stream usage stays absent.
