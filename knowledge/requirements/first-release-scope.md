---
type: Requirement
title: First release scope and non-goals
description: "The first release is a runnable local assistant with chat, tools, Obsidian and approvals; many things are deliberately excluded."
tags: [scope, non-goals]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

Success means the user can: run backend and web locally on the Mac, configure the gateway without hardcoded secrets, chat with Sonnet via the adapter with streaming, keep conversations across restarts, use a few safe tools, search and read the vault, see tool activity, approve sensitive actions, and reproduce the setup with automated tests.

## Non-goals
Multi-tenant SaaS, public registration, Kubernetes or microservices, a custom model, autonomous multi-agent systems, unrestricted computer control or shell, email sending or purchases without approval, native iOS or macOS apps before web works, always-on wake word, a dedicated vector database.

## Known gaps in the PRDs
End-to-end browser tests, a settings screen, attachments and uploads, retention and deletion policy, usage view and conversation search, a macOS and Linux CI job.

# Related Concepts
- [Modular monolith](../architecture/modular-monolith.md): scope of what the monolith delivers first
