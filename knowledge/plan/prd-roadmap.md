---
type: Fact
title: PRD roadmap and open items
description: 74 PRDs in docs/prds cover roadmap phases 0 to 10; this concept tracks order and what the user must provide.
tags: [plan, roadmap, prd]
generated: { by: agent/mcp, at: "2026-12-03T06:53:50Z" }
status: stable
---

Index: docs/prds/README.md. Architecture: docs/prds/00-target-architecture.md. Work one PRD per branch in dependency order and finish with a completion report.

## Phases
0 foundation (4), 1 provider (7), 2 chat (8), 3 agent runtime (8), 4 memory (11), 5 policy and approvals (7), 6 MCP (4), 7 jobs and integrations (10), 8 voice (6), 9 native clients (4), 10 deployment (5).

## Ordering notes
- Phases 2 and 3 can run on the fake provider while the gateway is still being probed.
- Auth (P5-06) must land before any non-localhost access.
- Semantic search (P4-11) is measure-first.

## Needed from the user
The live run of the Phase 1 gate, following `docs/live-checks.md` (dedicated low-budget key, `pnpm provider:ask`, `ANTON_LIVE_TESTS=1 pnpm test:live`, the probe extras). OBSIDIAN_VAULT_PATH and private folders to exclude (P4-01), a Brave API key (P4-10), voice sample recordings (P8-03). The gateway probe (P1-03) is done. The Phase 2 gate manual browser walkthrough is also pending: the README "Phase 2 manual checklist" covers P2-06 (stop the backend, see disconnected, restart, see recovery), P2-07 (long answer, scroll, cancel and reload, backend stop and Reload, hostile paste, keyboard and IME, themes and 360 px, VoiceOver) and P2-08 (new chat, reload mid-stream, backend restart with ANTON_DATABASE_PATH set to an absolute temp path for both pnpm dev:fake runs, rename, archive and Undo, deep link and unknown id, back and forward, drawer, toast at 360 px). The P2-07 rows in `docs/live-checks.md` for the real gateway also wait for the user. The P3-01 manual check (kill the server mid-stream with kill -9 under pnpm dev:fake and an absolute ANTON_DATABASE_PATH, restart, GET /api/v1/runs/:id shows interrupted, a new message works) is pending too, see `docs/live-checks.md`.

## Status
Phase 0 (P0-01 to P0-04) is done. Phase 1 tooling is done through P1-07: contract, fake provider with conformance suite, gateway discovery, the gateway adapter for text and errors, streaming with cancellation, tool calling with structured output, and the `provider:ask` smoke CLI with the opt-in live tests (ADR-0011). Everything is verified against mocks and fakes only. The real gateway has NEVER been called by the adapter, the CLI or the live tests. The Phase 1 gate is PENDING the user's live run: a real Sonnet request, streaming, and the open live checks (echo tool round trip, streamed tool-call shape, tool history without declared tools, nested strict schema, `include_usage`, abort and upstream billing, auth failure, and the P2-04 assumptions: consecutive user messages accepted, stream usage absent). P1-06 deviation still stands: usage on streams is met only if the gateway emits it. Image input has no PRD yet.

Phase 2 ran on the fake provider and did not wait for the gate. P2-01 (SQLite foundation, ADR-0012) is done: `packages/database` with `node:sqlite`, migrations, backups and `withTransaction`, wired into the server start. FTS5 on Linux is still unverified (P4-03). P2-02 (chat repositories, ADR-0013) is done: synchronous conversation and message repositories in `packages/domain` interfaces with SQLite and in-memory implementations, one contract suite for both. P2-03 (event contract, in-memory bus and SSE transport, ADR-0014) is done: types and the bus port in `packages/domain`, schemas in `packages/shared`, bus and `streamRunEvents` in `apps/server`. P2-04 (send-message use case, ADR-0015) is done: `apps/server/src/application` with a synchronous `sendMessage`, `cancelRun`, a run deadline and startup recovery of orphaned `streaming` messages. P2-05 (conversation HTTP API, ADR-0016) is done: `/api/v1` routes for conversations, messages, SSE and cancel, strict shared DTOs, a loopback-only Host and Origin guard, `startServer`, and a dev-only fake model entry (`pnpm dev:fake`) with a curl script that passed against it (scripted model, not the real gateway). P2-06 (web scaffold and typed API client, ADR-0017) is done except the manual real-browser check: `apps/web` (React 19, Vite 8 shell with a health-based connection indicator) and `packages/api-client` (strict response parsing, SSE over fetch with Last-Event-ID reconnect), a 22-case contract test in `apps/server`, and Vitest projects (node and jsdom). The built UI is not served yet, so `pnpm start` has no UI, and no CSP or security headers exist until P10-01. P2-07 (chat UI with streaming, ADR-0018) is done except the manual real-browser check: `apps/web/src/chat` with a `useRun` state machine, an in-house sanitizing Markdown renderer with zero new dependencies, recovery by reload and replay, Stop, and accessibility announcements. P2-08 (conversation history UI, ADR-0019) is done except the manual real-browser check: an in-house `/c/:id` History API router, a sidebar with list, rename and archive with Undo, FIFO toasts, `RoutedChat` replacing `ChatController`, reattach to a running answer, and a server auto-title from the first message (the title now carries the start of the first message by design). All web verification is jsdom only. History survives a restart (automated restart test). The tail parameter for messages stays deferred to a hardening PRD with retention.

Phase 2 gate: automated checks green (typecheck, lint, tests, build, docs:check, OKF, curl flow), manual browser walkthrough and live gateway run pending (user). The gate is NOT passed. Auth, rate limiting and OpenAPI remain deferred; P10-01 must serve index.html for non-API GET paths.

Phase 3 started on the fake provider. P3-01 (durable run state machine, ADR-0020) is done except the manual kill-the-server check (user): a `runs` table and `run_transitions` history (migration 0002), a pure transition table in `packages/domain` with a distinct terminal status `interrupted`, startup reconciliation (runs.interruptUnfinished, then failInterruptedStreaming kept as an orphan sweep), a self-heal of orphaned active runs in sendMessage, and `GET /api/v1/runs/:id` returning RunDto. The crash is simulated in automated tests by seeded rows and a restart, not by a killed process.

P3-02 (tool definition and registry, ADR-0021) is done, unit-tested only: `packages/tool-registry` with `defineTool` from a Zod schema, an in-memory registry, a read-only `ToolCatalog`, a five-field `ToolContext`, search ranking, and the risk and permission vocabulary in `packages/domain`. It is not wired into `apps/server` yet.

P3-03 (tool execution pipeline, ADR-0022) is done, unit and integration tested with scripted tools only: `packages/agent-runtime/src/tool-execution/` holds one guarded step chain (resolve against the offered set, parse, enabled, permissions, a low-risk-only `PolicyGate`, a late final guard, execute with timeout and abort, frame the result as untrusted data, persist), and `tool_executions` (migration 0003) stores hashes and sizes only. Startup reconcile now also marks running tool executions interrupted. The executor is composed by the loop since P3-04.

P3-04 (bounded agent loop, ADR-0023, decisions/bounded-agent-loop) is done, verified with scripted ports, the fake provider and SQLite only: `runAgent` in `packages/agent-runtime/src/loop/`, limits from `ANTON_AGENT_*` (a limit stop is a completed run with a fixed notice and reason `limit_reached`; the wall clock is soft; retries are opt-in), the `tool.requested`, `tool.started` and `tool.completed` events, and `pnpm dev:fake` with the dev-only `dev.echo` tool. The real gateway never ran a tool round trip (live checks pending) and the production registry is empty until P3-07. Next: P3-05 (context builder), which must re-include tool exchanges as atomic units and count the history window after filtering.

# Related Concepts
- [First release scope and non-goals](../requirements/first-release-scope.md): ordered plan that delivers the first release
- [IBM gateway (first model route)](../facts/ibm-gateway.md): gateway facts verified by the P1-03 probe
- [IBM gateway adapter: streaming and cancellation (P1-05)](../decisions/gateway-adapter-streaming.md): P1-05 is done and recorded here
- [IBM gateway adapter: tool calling and structured output (P1-06)](../decisions/gateway-adapter-tool-calling.md): P1-06 is done and recorded here
- [Provider smoke CLI and opt-in live tests (P1-07)](../decisions/provider-smoke-cli-and-live-tests.md): P1-07 tooling is done, the gate waits for the live run
- [SQLite foundation on node:sqlite (P2-01)](../decisions/sqlite-foundation.md): P2-01 is done and recorded here
- [Event contract and SSE transport (P2-03)](../decisions/event-contract-and-sse.md): P2-03 is done and recorded here
- [Send-message use case and run lifecycle (P2-04)](../decisions/send-message-use-case.md): P2-04 is done and recorded here
- [Conversation HTTP API, access policy and dev fake model (P2-05)](../decisions/conversation-http-api.md): P2-05 is done and recorded here; P2-08 added the auto-title.
- [Web client scaffold and typed API client (P2-06)](../decisions/web-client-and-api-client.md): P2-06 is done except the manual browser check.
- [Chat UI, run state and Markdown rendering (P2-07)](../decisions/chat-ui-and-markdown-rendering.md): P2-07 is done except the manual browser check.
- [Conversation navigation and history UI (P2-08)](../decisions/conversation-navigation-and-history-ui.md): P2-08 is done except the manual browser check.
- [Durable run state machine and startup reconciliation (P3-01)](../decisions/durable-run-state-machine.md): P3-01 is done except the manual kill-the-server check, and is recorded here.
- [Tool definition and registry (P3-02)](../decisions/tool-definition-and-registry.md): P3-02 is done and recorded here.
- [Tool execution pipeline (P3-03)](../decisions/tool-execution-pipeline.md): P3-03 is done and recorded here; P3-04 is next.
