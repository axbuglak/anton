---
type: Fact
title: PRD roadmap and open items
description: 74 PRDs in docs/prds cover roadmap phases 0 to 10; this concept tracks order and what the user must provide.
tags: [plan, roadmap, prd]
generated: { by: agent/mcp, at: "2026-12-02T00:33:17Z" }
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
OBSIDIAN_VAULT_PATH and private folders to exclude (P4-01), a Brave API key (P4-10), voice sample recordings (P8-03). The gateway probe (P1-03) is done. The real gateway key is needed again for the first live call in P1-07.

## Status
Phase 0 (P0-01 to P0-04) is done. In Phase 1, P1-01 to P1-05 are done: contract, fake provider with conformance suite, gateway discovery, the gateway adapter for text and errors, and streaming with cancellation (mock gateway only, no live call yet). Next: P1-06 tool calling and usage. The live streaming check (smoke CLI, Ctrl-C mid-stream) moved to P1-07.

# Related Concepts
- [First release scope and non-goals](../requirements/first-release-scope.md): ordered plan that delivers the first release
- [IBM gateway (first model route)](../facts/ibm-gateway.md): gateway facts verified by the P1-03 probe
- [IBM gateway adapter: streaming and cancellation (P1-05)](../decisions/gateway-adapter-streaming.md): P1-05 is done and recorded here, next is P1-06
