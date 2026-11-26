---
type: Architecture
title: Package boundaries and dependency rules
description: "Dependencies point inward; the core imports no vendor SDK, framework or client, and apps/server is the only wiring point."
tags: [architecture, packages, lint]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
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

## Decision history
The user layout omitted domain, policy and jobs. They were added because domain keeps lower layers from importing upward, policy is a security boundary needing its own tests, and jobs is reused by reminders, backups and integrations. MCP was added as integrations/mcp.

# Related Concepts
- [Bounded agent loop](agent-loop.md): agent-runtime depends only on interfaces
