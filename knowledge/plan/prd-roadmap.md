---
type: Fact
title: PRD roadmap and open items
description: 74 PRDs in docs/prds cover roadmap phases 0 to 10; this concept tracks order and what the user must provide.
tags: [plan, roadmap, prd]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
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
Gateway probe (P1-03), OBSIDIAN_VAULT_PATH and private folders to exclude (P4-01), a Brave API key (P4-10), voice sample recordings (P8-03).

## Status
Planning complete, nothing implemented yet. Start at P0-01.

# Related Concepts
- [First release scope and non-goals](../requirements/first-release-scope.md): ordered plan that delivers the first release
- [IBM gateway (first model route)](../facts/ibm-gateway.md): P1-03 gateway probe is an open dependency
