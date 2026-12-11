---
type: Decision
title: "Phases 6 to 10: MCP, jobs, integrations, native clients and deployment"
description: "MCP, durable jobs, notifications, Telegram, Home Assistant, a PWA and macOS shell, and a production deployment are built and mock verified only; Phase 8 voice and P4-11 are deferred by decision."
tags: [phase-6, phase-7, phase-9, phase-10, mcp, jobs, telegram, home-assistant, deployment, security, deferred]
generated: { by: agent/cli, at: "2026-12-11T08:35:01Z" }
status: stable
stale_after: 2027-03-11
---

Recorded in docs/adr/0044 to 0047 (MCP and integration management), 0050 to 0059 (jobs, notifications, contract, Telegram, Home Assistant, dashboard), 0055 and 0070 to 0072 (push, PWA, desktop shell) and 0060 to 0064 (deployment). Everything is verified with mocks, fakes, generated data and temp SQLite only. The real gateway, a real browser, a phone, a Mac build, a Telegram bot, Home Assistant, real MCP servers and real hardware have not been run: docs/live-checks.md lists each check.

## Decisions
- MCP servers are off by default and user configured. Their tools join the one tool pipeline under local risk and permissions (default high), and a removed or re-registered tool revokes its open approvals. A server or tool-list change needs a hash-bound review before tools are offered again.
- Jobs are durable in SQLite. A job that is not replay safe is never replayed, and a job that acts on the world must use the tool pipeline and approvals.
- Integrations implement one contract with closed-code health. Disabling one stops its listeners, hides its tools and also stops its retrieval and search.
- Telegram and Home Assistant are external and untrusted. Only the allowlisted owner in a private chat is served. High-risk Home Assistant actions (locks, covers, alarms, scenes, scripts, unknown domains) always need approval and a policy file cannot lower them. Telegram offers Approve only when the whole approval is shown in the message.
- The mobile client is an installable PWA and the macOS client a thin Tauri shell (ADR-0070). Push payloads carry a kind and an opaque id only.
- Deployment is a same-origin production image with a read-only root, readiness at /api/v1/ready, private access over Tailscale (ADR-0062 is Proposed until the user confirms it) and a backup with a tested restore.

## Deferred by the user
- All of Phase 8 (voice): no voice in the mobile client or the macOS shell.
- P4-11 semantic search: a decision after measuring keyword search on the real vault.

## Open risks
- A few unrelated tests failed intermittently on busy full runs and passed alone, with no failure message captured: agent-loop, MemoryPage and task-routes integration tests.
- The Tauri Rust code was never compiled and every Tauri, Telegram and Home Assistant protocol detail is marked for re-verification in its ADR.

# Related Concepts
- [Security test suite (P5-07)](security-test-suite.md)
- [Voice mode scope](voice-mode-scope.md)
- [Brave Search API for web search](brave-web-search.md)
- [Deployment targets and remote access](deployment-targets.md)
