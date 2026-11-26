---
type: Architecture
title: Modular monolith
description: One backend process hosts distinct modules behind interfaces; all clients are thin and share it.
tags: [architecture, monolith, scope]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

Anton is a modular monolith. Web, mobile, macOS and voice clients all talk to one backend and share identity, conversations, memory, tools, permissions and task state.

## Rules
- No microservices initially.
- Split a module into its own process only for a concrete reason: different permissions, heavy or incompatible dependencies, independent restarts, crash isolation, different resource needs, or independent scaling. The likely first candidate is a document or OCR worker.
- Not allowed without a measured need: Kubernetes, Kafka, RabbitMQ, Redis, PostgreSQL, a vector database, a separate API gateway, an agent framework.

## Flow
```mermaid
flowchart TD
    Clients["Clients: web, mobile, macOS, voice"] -->|HTTP and SSE| API["apps/server API"]
    API --> Runtime["agent-runtime"]
    Runtime --> Providers["model-providers"]
    Runtime --> Tools["tool-registry"]
    Tools --> Policy["policy and approvals"]
    Runtime --> Memory["memory"]
    Runtime --> DB[("SQLite")]
    Memory --> Vault[("Obsidian vault")]
```

Details: docs/prds/00-target-architecture.md

# Related Concepts
- [Package boundaries and dependency rules](package-boundaries.md): dependency rules that keep the monolith modular
