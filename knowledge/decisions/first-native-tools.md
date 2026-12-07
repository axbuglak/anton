---
type: Decision
title: First native tools (P3-07)
description: "system.get_time ships in the production registry and a dev-only system.echo replaces dev.echo; a plain toolContractChecks helper in tool-registry gives later tools one contract test."
tags: [tools, p3-07, system-get-time, contract-tests]
generated: { by: agent/mcp, at: "2026-12-07T19:00:00Z" }
status: stable
---

Recorded in docs/adr/0026-first-native-tools.md (ADR-0026). Verified with the fake provider, a real SQLite database and the real pipeline only. The real gateway never saw a request with tools, a live check is pending.

## Decision
- `system.get_time` (optional IANA timezone, default UTC, time from the injected `ToolContext.clock`, risk low, no permissions) is in the production registry.
- `dev.echo` became `system.echo`, registered only when config is not production. `createNativeToolRegistry` in `apps/server/src/tools/native-tools.ts` is the one registration point.
- `search_tools` keeps its P3-06 wiring (registered when another tool exists, hidden while everything fits). It is not marked essential.
- `toolContractChecks(tool, spec)` in `packages/tool-registry` returns named cases without a test-runner import. Timeout enforcement and error normalization stay in the pipeline tests.
- Authoring guide: docs/08_TOOLS_AND_MCP.md section 8.4.1.

## Residual risks
Real model behaviour with a `tools` key on every request is unobserved.

# Related Concepts
- [Tool discovery](tool-discovery.md)
- [Tool definition and registry](tool-definition-and-registry.md)
- [Tool execution pipeline](tool-execution-pipeline.md)
