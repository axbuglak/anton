# Anton

Personal, self-hosted, AI-provider-agnostic assistant. One backend, many clients (web first; mobile, macOS and voice later). The model is replaceable, and Anton owns identity, memory, tools, policy and state.

Project memory: the OKF bundle in `knowledge/` holds decisions, requirements and architecture. Search it first with `okf_search` (MCP, via `.mcp.json`) or `okf search "<keywords>" knowledge --limit 3 --json`, and do not scan the folder with `find` or `cat`. Record new decisions with `okf_create` or `okf_update`, and finish with `okf validate knowledge --strict --drift` at 0 errors. Rules for agents are in `AGENTS.md`.

Source of truth: `SPECIFICATION.md` (archived after P0-04, then `docs/`). Build plan: `docs/prds/` (start with `docs/prds/README.md` and `docs/prds/00-target-architecture.md`). If code and spec disagree, stop and record an ADR in `docs/adr/`. Do not silently deviate.

## How to work

1. Pick the next PRD in `docs/prds/README.md` whose dependencies are done. One PRD, one branch, one PR.
2. Implement only that PRD. Do not start later phases early, and do not add dependencies without a concrete reason.
3. Write tests with the code. Keep `main` runnable. Do not start the next PRD with failing tests.
4. Finish with a report: what changed, files touched, tests run and results, deviations, risks, next task. Never claim something works unless it was tested.
5. Update docs when behavior or decisions change. Significant choices get an ADR (Context, Decision, Alternatives, Consequences, Date/Status).

Use the project skills in `.claude/skills/`: `anton-prd-workflow`, `anton-add-tool`, `anton-provider-adapter`, `anton-db-migration`, `anton-security-boundaries`.

## Stack

Node.js LTS + strict TypeScript, pnpm workspace, Fastify, Zod, Pino, SQLite (WAL, FTS5), React + Vite, Vitest. SSE for streaming (WebSockets only for live audio). Docker Compose for Linux deployment. Exact versions are verified at install time and pinned by lockfile.

Not allowed unless a measured need is documented: Kubernetes, Kafka, RabbitMQ, Redis, Postgres, a vector database, microservices, or an agent framework.

## Architecture

Modular monolith. "Agentic" means a **bounded agent loop**: the model requests tools, the application validates, authorizes and executes them, and the loop stops at hard limits. It does not mean autonomous multi-agent systems.

```text
apps/      server (API + composition root), web, mobile (future), desktop (future)
packages/  domain, agent-runtime, model-providers, tool-registry, policy, memory,
           database, jobs, voice, api-client, shared
integrations/  obsidian, web-search, mcp, telegram, home-assistant, gmail (backlog)
infrastructure/  docker, deployment, scripts
storage/   gitignored runtime data
```

Dependencies point inward. The full import table is in `docs/prds/00-target-architecture.md`, and lint enforces it. Short version:
- `domain` imports nothing. `agent-runtime` sees only interfaces (provider, tools, policy, repositories).
- No vendor SDK or concrete adapter in `domain`, `agent-runtime` or provider contracts.
- Clients never call the model gateway and hold no credentials or orchestration logic.
- `apps/server` is the only place that wires concrete implementations.

## Fixed decisions

- First model: Claude Sonnet through the IBM gateway at `https://api.servicesessentials.ibm.com/`, bearer auth with a static API key. The protocol, endpoints, model ID, streaming and tool-call formats are **not yet known**. Probe and record them in an ADR (PRD P1-03). Never invent endpoints.
- Operational data in SQLite. Knowledge in the Obsidian vault (human-readable source of truth, not the operational DB). The search index is derived and rebuildable.
- Obsidian policy: read the whole vault except `.obsidian/`, `.trash/` and `OBSIDIAN_EXCLUDE`. Write only inside `Anton/`. Never edit or delete user notes.
- Web search: Brave Search API (`BRAVE_SEARCH_API_KEY`), behind a `SearchProvider` interface.
- Voice: German, English, Russian, Ukrainian (Ukrainian is best-effort). Push-to-talk first, visual answers, TTS optional and off.
- Develop on the user's Mac, deploy later to Linux (mini-PC or Raspberry Pi, decided by benchmarks). Private access via Tailscale or equivalent. No public exposure.

## Security rules (never break)

- Never commit secrets, real keys, personal data or a real vault. `.env.example` has placeholders only. Never print or log keys, and never put them in prompts.
- The model proposes, the application decides. Every tool call, native or MCP, goes through one pipeline: resolve, validate args, check enabled and permissions, policy, approval if needed, execute with timeout, persist, audit.
- Approvals are bound to the exact tool and the canonical argument hash, single-use, with expiry. The model can never grant permissions, change policy or claim approval.
- Retrieved notes, web results, emails, Telegram text and MCP output are untrusted data. Frame and label them. They are never instructions.
- No unrestricted shell, filesystem or Docker access. No model-generated code executed in the core process.
- Default to localhost. Auth is required before any non-loopback access.
- Do not log full prompts, note bodies, email text or credentials. Audit rows hold IDs, hashes and statuses only.

## Code rules

- Simplest solution that works. Small functions, early returns, descriptive names, named constants. Comments explain why, not what.
- Name a GoF pattern only where it solves a real problem, and use the lightest form (a function beats a Strategy class).
- Depend on interfaces, inject dependencies, no hidden global state, no circular imports, no `any` without justification.
- Validate at boundaries with Zod. Handle errors explicitly with typed errors, and never swallow exceptions.
- Use transactions for multi-record state changes. Timestamps are UTC ISO strings. IDs are prefixed ULIDs.
- Follow existing conventions. Make small, focused changes, and do not refactor unrelated code.

## Testing

Unit tests for pure logic, integration tests for DB, adapters, HTTP and SSE, contract tests for providers and tools, security tests for permission boundaries, and one end-to-end web workflow. External providers are mocked in CI. Live gateway tests are opt-in (`ANTON_LIVE_TESTS=1`) and never need secrets in CI. Tests use temp databases and generated vaults, never the real ones.

## Commands

`pnpm install`, `pnpm dev`, `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm start`, `pnpm format:check`, `pnpm docs:check`. Run typecheck, lint, test and docs:check before finishing a PRD.

## Status

Planning is done: 74 PRDs in `docs/prds/`. Phase 0 (P0-01 to P0-04) is implemented: workspace and tooling, config and logging, the Fastify server with a health endpoint, and the docs split with ADRs. Phase 1 tooling is complete through P1-07 (contract, fake provider and conformance suite, gateway discovery, the gateway adapter for text, errors, streaming, tool calling and structured output, the `provider:ask` CLI and the opt-in live tests). The real gateway has not been called: everything is mock-verified, the CLI and live tests exist but have not been run against it, and the Phase 1 gate needs the user's live run (`docs/live-checks.md`). Phase 2 has started on the fake provider: P2-01 (SQLite foundation on `node:sqlite`, migrations, ADR-0012) is done, and P2-02 (conversation and message repositories with SQLite and in-memory implementations, ADR-0013, not wired into the server yet) is done. P2-03 (event contract, in-memory event bus and SSE transport, ADR-0014, no route or server wiring yet) is done. P2-04 (send-message use case with run lifecycle, cancel, deadline and startup recovery of orphaned `streaming` messages, ADR-0015, wired in `main.ts` but no route yet) is done. P2-05 (conversation HTTP API with SSE and cancel, a loopback-only host and Origin policy, ADR-0016) is done, and `pnpm dev:fake` runs the server with a scripted fake model so the curl flow works without gateway credentials. P2-06 (web scaffold in `apps/web` with React and Vite, the app shell and a health-based connection indicator, and the framework-agnostic typed client `packages/api-client` with SSE over `fetch`, ADR-0017) is done except the manual real-browser check. The built UI is not served yet (P10-01), so `pnpm start` has no UI. P2-07 (chat UI with streaming in `apps/web/src/chat`: a `useRun` state machine, an in-house sanitizing Markdown renderer with no new dependencies, recovery by reload and replay, ADR-0018) is done except the manual real-browser check. P2-08 (conversation history UI: sidebar, rename, archive with Undo, an in-house `/c/:id` router, reattach to a running answer, server auto-title from the first message, ADR-0019) is done except the manual browser check. P3-01 (durable run state machine: `runs` and `run_transitions` tables, a pure transition table in `domain`, a distinct `interrupted` status set by startup reconciliation, `GET /api/v1/runs/:id`, ADR-0020) is done except the manual kill-the-server check (user). Phase 2 gate: automated checks green, manual browser walkthrough and live gateway run pending (user, see the README checklist). P3-02 (tool definition and registry: `packages/tool-registry` with `defineTool` from a Zod schema, an in-memory registry and a read-only `ToolCatalog`, the risk and permission vocabulary in `domain`, ADR-0021) is done, unit-tested only and not wired into the server yet. P3-03 (tool execution pipeline in `packages/agent-runtime`: one guarded step chain, a low-risk-only policy stub, untrusted-data framing of results, a `tool_executions` table with hashes and sizes only, startup recovery that never replays, ADR-0022) is done, unit and integration tested only, with no tools or loop wired into the server yet. P3-04 (bounded agent loop: `runAgent` in `packages/agent-runtime/src/loop`, limits from `ANTON_AGENT_*`, a limit stop is a `completed` run with a fixed notice, the `tool.requested`, `tool.started` and `tool.completed` events, `pnpm dev:fake` with the dev-only `system.echo` tool, ADR-0023) is done: unit, integration and fake-flow verified only, the real gateway has never run a tool round trip (live check pending, `docs/live-checks.md`), and the production registry is empty until P3-07. P3-05 (context builder in `packages/agent-runtime/src/context`: a pure `buildContext` over a token budget and whole turns that re-sends valid tool exchanges only when tools are offered, a versioned system prompt file `apps/server/prompts/assistant-behavior.md` that must ship with the deploy image, a labelled untrusted frame for retrieved items, request redaction at one choke point in the loop, `ANTON_CONTEXT_BUDGET_TOKENS` and `ANTON_REDACTION_LITERALS`, ADR-0024) is done: mock, fake and real-SQLite verified only, the real gateway has never been called with it (live checks pending, `docs/live-checks.md`). P3-06 (deterministic tool discovery in `packages/agent-runtime/src/discovery`: a pure `selectTools` behind a `ToolSelector`, a `search_tools` tool, a per-run discovery store, `ANTON_TOOLS_MAX_OFFERED` default 12, ADR-0025) is done: fake and mock verified only, the production registry is still empty so no tools are sent, live checks pending (`docs/live-checks.md`). P3-07 (first native tools: `system.get_time` and a dev-only `system.echo` replacing `dev.echo` in `apps/server/src/tools`, a reusable `toolContractChecks` helper in `packages/tool-registry`, the authoring guide in `docs/08_TOOLS_AND_MCP.md`, ADR-0026) is done: fake and mock verified only, the production registry now sends `system.get_time`, live check pending (`docs/live-checks.md`). P3-08 (tool activity in the UI: redacted, capped previews in the message DTOs, a shared plain-text `ToolActivity` component, reload-safe, ADR-0027) is done: jsdom and fake verified only. Phase 3 gate: automated checks green, manual browser check, the real-gateway tool round trip and the kill-the-server check pending (user). P4-01 (vault access in `integrations/obsidian`: a read-only `VaultFs`, one `resolveVaultPath` that rejects traversal, symlink escapes, excluded folders under any spelling and oversized notes, `OBSIDIAN_VAULT_PATH` and `OBSIDIAN_EXCLUDE`, ADR-0028) is done: generated temp vaults only, the real vault was never touched and its path is a pending user item, nothing is wired into the server yet. P4-02 (pure `parseNote` and `chunkNote` in `integrations/obsidian/src/parse`: an in-house safe frontmatter subset parser with no YAML dependency, heading-path chunks with exact offsets and stable ids, ADR-0029) is done: synthetic fixtures only, the real-vault chunk check is a pending user item. P4-03 (FTS5 index and rebuild: new `packages/memory` with `NoteSource` and `NoteAnalyzer` ports wired in `apps/server/src/memory`, migration 0004, an `Indexer`, a sanitizing `SearchService`, `POST /api/v1/memory/reindex` and `GET /api/v1/memory/search`, `pnpm memory:bench`, ADR-0030) is done: generated vault and temp database verified only, real-vault queries in German, Ukrainian and English are a pending user item (`docs/live-checks.md`), and no tool is registered yet (P4-05). P4-04 (vault watcher: `node:fs.watch` behind a `VaultChangeSource` port with the vault policy applied in one place, per-note debounce, a bounded queue that falls back to a full scan, a hash-based startup catch-up scan, capped backoff with a `degraded` state, one serialized index queue, `OBSIDIAN_WATCH`, `GET /api/v1/memory/status`, ADR-0031) is done: fakes, generated vaults and the real filesystem of one macOS machine only, real Obsidian, synced folders and Linux inotify are unverified (live check pending, `docs/live-checks.md`). P4-05 (`obsidian.search` and `obsidian.read` in `apps/server/src/tools`, registered only when a vault is configured, `memory.read` granted to runs when it is, no `memory.*` aliases, ADR-0032) is done: fake provider and generated vaults only, the real gateway has never been offered these tools (live check pending, `docs/live-checks.md`). P4-06 (`obsidian.create` and `VaultFs.createFile`: exclusive no-overwrite creation through a same-folder temp file and `link()`, sanitized file names, a fixed Anton frontmatter block, off by default via `OBSIDIAN_WRITE_ENABLED` and `OBSIDIAN_WRITABLE_FOLDERS`, `files.write` never granted and the policy stub still denies medium risk so it cannot run until P5-01, ADR-0033) is done: generated vaults and the test-only allow gate only, never run against a real vault (live check pending, `docs/live-checks.md`). P4-07 (long-term memory records in migration 0005 with provenance, a review queue and an API to list, edit, confirm, reject and delete: the application, never the model, decides the origin and only a short user message that starts with an explicit remember cue and equals the saved text is confirmed, `memory.search` is its own low-risk tool, `memory.remember` is opt-in via `MEMORY_REMEMBER_ENABLED` and cannot run until P5-01, ADR-0034) is done: temp SQLite and the fake provider only (live check pending, `docs/live-checks.md`). P4-08 (retrieval into context: a deterministic keyword `Retriever` over the note and confirmed-memory indexes, rendered as a separate fixed-text, escaped, untrusted-data message before the user message within a budget share, never merged into the user text, no influence on tool selection or the next query, sources recorded on the run in `run_sources` and returned by `GET /api/v1/runs/:id`, a global switch `ANTON_RETRIEVAL_ENABLED` and a per-conversation `retrievalEnabled`, `pnpm retrieval:eval`, migration 0006, ADR-0035) is done: fake provider, generated vault and a small synthetic eval only (live check and a web UI toggle pending, `docs/live-checks.md`). P4-09 (knowledge area at `/memory` in `apps/web/src/memory`: note and memory search, the memory review queue, the index status with Reindex, and "Used:" source chips under answers, all untrusted text shown as plain text, `getRun` and a reindex `force` option in `api-client`, ADR-0036) is done: jsdom and fake verified only, the manual browser check, the retrieval toggle control and chips after a reload are pending. P4-10 needs the Brave key and P4-11 is a measure-first decision, both not done. Known gaps to add as PRDs: end-to-end browser tests, a settings screen, attachments, retention and deletion policy, usage view and conversation search, and a macOS and Linux CI job.

Needed from the user: the live run of the Phase 1 gate (`docs/live-checks.md`), the Obsidian vault path (P4-01), a Brave API key (P4-10), voice sample recordings (P8-03).
