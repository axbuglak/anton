# Target architecture

Source: `SPECIFICATION.md` §3, §19 and the layout the user supplied. This is the structure every PRD builds toward. Directories are created by the PRD that first needs them, not up front.

## Style

A **modular monolith**: one backend process, many clients, no microservices (spec §3.1).

"Agentic" here means a **bounded agent loop**: the model requests tools, the application validates, authorizes and executes them, and the loop stops at hard limits (spec §6). It does not mean autonomous multi-agent systems, which the spec lists as a non-goal for the first release (§1.4). The loop is built in P3-04, and there is no agent framework (§4.7).

## Layout

The root folder is `anton/` (the repo name). The spec's product name is Anton, and the layout you pasted says `jarvis/`, so rename it if you prefer.

```text
anton/
├── apps/
│   ├── server/             # Fastify backend: API layer + composition root
│   ├── web/                # React + Vite client
│   ├── mobile/             # future (P9)
│   └── desktop/            # future (P9)
│
├── packages/
│   ├── domain/             # + added: pure types and invariants, imports nothing
│   ├── agent-runtime/      # tool execution pipeline (P3-03), bounded loop, context builder
│   ├── model-providers/    # contract + adapters (ibm-gateway, fake)
│   ├── tool-registry/      # tool metadata, registry, read-only catalog
│   ├── policy/             # + added: permissions, risk rules, approvals
│   ├── memory/             # retrieval, memory records, search service
│   ├── database/           # SQLite, migrations, repositories
│   ├── jobs/               # + added: durable queue, scheduler
│   ├── voice/              # state machine, STT contract
│   ├── api-client/         # typed client for web, mobile, desktop
│   └── shared/             # DTOs and event schemas shared with clients
│
├── integrations/
│   ├── obsidian/
│   ├── web-search/         # Brave Search API
│   ├── telegram/
│   ├── home-assistant/
│   └── gmail/              # backlog (P7-10)
│
├── infrastructure/
│   ├── docker/
│   ├── deployment/         # Compose, backup and restore scripts
│   └── scripts/
│
├── storage/                # gitignored runtime data (the spec calls it data/)
├── docs/                   # spec split, ADRs, PRDs
└── .env.example
```

### Differences from the layout you pasted

I added three packages that the spec lists but your layout omits. Tell me if you would rather fold them in.

| Added | Why it is separate | If folded in |
|---|---|---|
| `domain` | Shared types with zero dependencies, so lower layers never import upward | Types would go in `shared`, which also holds client DTOs and would pull client concerns into the backend core |
| `policy` | Approval and permission logic is a security boundary and needs its own tests (spec §3.3) | It would live inside `tool-registry`, mixing "what tools exist" with "what is allowed" |
| `jobs` | The queue and scheduler are used by reminders, backups and integrations | It would live inside `server`, which makes it harder to reuse and test |

Other small differences: `storage/` replaces the spec's `data/` (same purpose), `deployment/` sits beside `docker/` as in your layout, and `goodnotes-ingestion` is omitted because it is only in the backlog.

## Dependency rules

The rule is: arrows point inward, and nothing in the core imports a vendor SDK, a framework, or a client.

| Package | May import | Must not import |
|---|---|---|
| `domain` | nothing | everything else |
| `shared` | `domain` (types only) | server code, React |
| `database` | `domain` | `agent-runtime`, integrations |
| `model-providers` | `domain` | `database`, `agent-runtime` |
| `tool-registry` | `domain`, `policy` (interface) | integrations, `database` |
| `policy` | `domain` | `tool-registry`, `agent-runtime` |
| `memory` | `domain`, `database` | `agent-runtime` |
| `jobs` | `domain`, `database` | `agent-runtime` |
| `agent-runtime` | `domain` and interfaces of providers, tools, policy, repositories | any vendor SDK, concrete adapters |
| `integrations/*` | `domain`, `tool-registry` (to register tools), `shared` | `agent-runtime`, `apps/*` |
| `voice`, `api-client` | `shared`, `domain` | `database`, server code |
| `apps/server` | everything (composition root only) | `apps/web` |
| `apps/web`, `mobile`, `desktop` | `api-client`, `shared`, `voice` | server code, provider SDKs |

`apps/server` is the **only** place where concrete implementations are chosen and wired (dependency injection). P0-01 enforces these rules with lint, and a violation fails the build.

## Runtime flow

```text
client ──HTTP/SSE──► apps/server (API: auth, validate, stream)
                          │
                          ▼
                    agent-runtime  ◄── context builder ◄── memory (retrieval)
                     │        │
        model-providers   tool-registry ──► policy ──► approval (pause/resume)
        (ibm-gateway)         │
                              ├── native tools ── integrations/obsidian, web-search
                              └── MCP tools ───── integrations/mcp
                          │
                    database (SQLite)      jobs ──► notifications
```

Every tool call, native or MCP, passes through one pipeline: resolve, validate, policy, approval if needed, execute with timeout, persist, audit (P3-03 and P5). The pipeline lives in `agent-runtime` (`src/tool-execution/`), not in `tool-registry`: it needs `node:crypto` for the argument hash, and `tool-registry` bans Node built-ins because tool authors import it ([ADR-0022](../adr/0022-tool-execution-pipeline.md)).

The context builder (P3-05) also lives in `agent-runtime` (`src/context/`): a pure function that turns stored history, the system prompt, retrieved items and the offered tool definitions into the messages of round 1, within a token budget. The loop redacts every outgoing request at one place. Reading rows, loading the prompt file (`apps/server/prompts/`), config and logging stay in `apps/server` ([ADR-0024](../adr/0024-context-builder.md)).

## Where each piece is built

| Package or app | First created by |
|---|---|
| `apps/server`, `shared` | P0-01, P0-03 |
| `domain`, `model-providers` | P1-01, P1-02 |
| `database` | P2-01 |
| `api-client`, `apps/web` | P2-06 |
| `agent-runtime`, `tool-registry` | P3-01 to P3-04 |
| `integrations/obsidian`, `memory` | P4-01 to P4-08 |
| `integrations/web-search` | P4-10 |
| `policy` | P5-01 |
| `integrations/mcp` | P6-01 (an addition, since MCP is not in your layout) |
| `jobs` | P7-01 |
| `integrations/telegram`, `home-assistant` | P7-07, P7-08 |
| `voice` | P8-01 |
| `apps/mobile`, `apps/desktop` | P9-02, P9-04 |
| `infrastructure/*` | P10-01 and later |
