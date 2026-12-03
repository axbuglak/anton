---
type: Architecture
title: Package boundaries and dependency rules
description: "Dependencies point inward; the core imports no vendor SDK, framework or client, and apps/server is the only wiring point."
tags: [architecture, packages, lint]
generated: { by: agent/mcp, at: "2026-12-03T03:09:17Z" }
status: stable
---

Layout: apps (server, web, mobile, desktop), packages (domain, agent-runtime, model-providers, tool-registry, policy, memory, database, jobs, voice, api-client, shared), integrations (obsidian, web-search, mcp, telegram, home-assistant, gmail), infrastructure (docker, deployment, scripts), storage (gitignored runtime data).

## Rules
- domain imports nothing.
- agent-runtime sees only interfaces: provider, tools, policy, repositories. Never a vendor SDK or a concrete adapter.
- model-providers, database, policy, memory and jobs depend on domain only (memory and jobs also on database).
- integrations register tools through tool-registry and never import agent-runtime or apps.
- Clients (web, mobile, desktop) use api-client, shared and voice only. They hold no credentials and no orchestration logic.
- apps/server is the only place that picks and wires concrete implementations (dependency injection).
- Lint enforces these rules from P0-01 onward; a violation fails the build.

## Clients (since P2-06)
- apps/web (React, Vite) and packages/api-client exist. The web app imports only api-client and shared. api-client is framework-agnostic: no React, no DOM, and lint bans browser globals in it; fetch, timers and randomness are injected.
- A contract test between the real client and the real routes lives in apps/server, because the server is the composition root.
- The built UI is not served by the backend until P10-01.

## Tool registry (since P3-02)
- packages/tool-registry exists. Its runtime dependencies are domain and zod only. It does not import policy (the boundary table allows it, but nothing needs it yet) or model-providers.
- The risk and permission vocabulary (`RISK_LEVELS`, `PERMISSIONS`) lives in domain (`tool-policy.ts`), because policy may import only domain.
- Lint in tool-registry (tests included) bans vendor SDKs, every Node built-in (bare names such as `fs` and `child_process` as well as `node:*`) and the globals `process`, `Buffer`, `fetch` and `require`, so tools reach capabilities only through ToolContext. Other globals (timers, `globalThis`, `eval`) and computed dynamic imports are not covered. Only apps/server holds the write-side registry; the read-only catalog is a compile-time type.
- apps/server does not use the registry yet (wiring is P3-07).

## Agent runtime package (since P3-03)
- packages/agent-runtime exists and holds the tool execution pipeline in `src/tool-execution/`. Its dependencies are domain, tool-registry and model-providers (the last for types only, in `type-assertions.ts`, which checks that `ModelFacingTool` and the provider `ToolDefinition` stay mutually assignable).
- The pipeline is here and not in tool-registry because it needs `node:crypto` for the argument hash (`argument-hash.ts`) and tool-registry bans Node built-ins (ADR-0022). The earlier layout comment that put the execution pipeline in tool-registry was corrected.
- `canonicalJson` and the tool execution types and repository port live in domain; the SQLite repository lives in database and is part of `createSqliteChatRepositories`. apps/server lists agent-runtime as a dependency but does not compose the executor yet: only the integration test imports it, and `createChatServices` wires just the repository and startup reconciliation. Composing the executor is P3-07 (with the loop from P3-04).

## Decision history
The user layout omitted domain, policy and jobs. They were added because domain keeps lower layers from importing upward, policy is a security boundary needing its own tests, and jobs is reused by reminders, backups and integrations. MCP was added as integrations/mcp.

# Related Concepts
- [Bounded agent loop](agent-loop.md): agent-runtime depends only on interfaces
- [Web client scaffold and typed API client (P2-06)](../decisions/web-client-and-api-client.md): first clients: apps/web and packages/api-client follow the client rule.
- [Tool definition and registry (P3-02)](../decisions/tool-definition-and-registry.md): tool-registry dependencies and the domain vocabulary
- [Tool execution pipeline (P3-03)](../decisions/tool-execution-pipeline.md): why the pipeline lives in agent-runtime
