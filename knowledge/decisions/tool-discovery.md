---
type: Decision
title: Deterministic tool discovery (P3-06)
description: "A pure selectTools behind a ToolSelector offers at most ANTON_TOOLS_MAX_OFFERED tools per request: essential tools, search_tools, tools found in this run, then keyword matches, sorted by id; search_tools is hidden when everything fits."
tags: [tool-discovery, p3-06, tools, limits, search, agent-loop]
generated: { by: agent/mcp, at: "2026-12-04T18:48:41Z" }
status: stable
---

Recorded in docs/adr/0025-tool-discovery.md (ADR-0025). Implemented in P3-06, verified with the scripted fake model, the fake provider and stand-in tools only. The production registry is empty until P3-07, so no tools are sent yet. The real gateway and a real model were never used.

## Decision
- Selection lives in `packages/agent-runtime/src/discovery/`: a pure `selectTools` and a `ToolSelector` interface (Strategy). It reuses the registry `search` and `tokenize`. No `ToolMetadata` change.
- Eligible tools: enabled, permitted, healthy (an `isHealthy` hook for P7-06).
- Cap: `ANTON_TOOLS_MAX_OFFERED`, default 12, range 1 to 64. A user-tunable guess: the schema size is unmeasured.
- Precedence under the cap: essential tools, `search_tools`, tools discovered in this run (most recent first, at most 8), keyword matches of the user text. The final list is sorted by id in code-unit order.
- All-fit shortcut: when every eligible tool fits, all are offered and `search_tools` is hidden.
- Essential tools come from a config list at the composition root (empty now), not a metadata flag, so an MCP tool cannot claim it.
- `search_tools` is a hand-built native tool (low risk, no permissions, strict input, up to 5 results). It is registered only when another tool exists, so an empty registry still sends no `tools` key.
- Per-run state is a runId-keyed in-memory `DiscoveryStore` shared by the tool and the selector. It is not in `ToolContext` (fixed at five fields) and not in `LoopState`. `runAgent` ends it in a `finally`.
- `prepareRun` and the loop both call the selector, so the tools priced in the context budget match round 1.
- German and English normalization (stopwords, ae/oe/ue, suffix trimming for long words). Russian and Ukrainian match through keywords only.

## Residual risks
Suffix trimming heuristics. `search_tools` captures the server-wide granted permissions (must become per run in P5). The store is process-global. Repeated `search_tools` calls count against the round and execution limits. Live behaviour with a real model and more than 12 tools is unobserved and needs real tools from P4.

## Inherited
P3-07 registers the first tools. P4-05 adds multilingual keywords and picks essential tools. P7-06 supplies `isHealthy`. P5 makes permissions per run.

# Related Concepts
- [Tool definition and registry (P3-02)](tool-definition-and-registry.md): Reuses the registry search and tokenize; ToolContext stays at five fields.
- [Bounded agent loop (P3-04)](bounded-agent-loop.md): The loop calls the selector each round and ends the run's discovery state.
- [Context builder, system prompt and request redaction (P3-05)](context-builder.md): The offered tool definitions are priced as fixed context cost.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P3-06 is done (mock and fake only); P3-07 is next.
