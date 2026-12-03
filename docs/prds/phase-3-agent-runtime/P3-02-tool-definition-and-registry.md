# P3-02 — Tool definition and registry

**Phase:** 3 · **Depends on:** P1-01 · **Size:** M

## Goal
One application-owned catalog of tools with metadata separated from implementation. Native tools register here now and MCP tools later (P6).

## Scope
- `packages/tool-registry`: `ToolMetadata` (id, name, description, inputSchema, risk, permissions, timeoutMs, enabled, source, version) and a `ToolImplementation` (`execute(input, context)`).
- Native tool authoring helper: define a tool with a Zod schema; the JSON Schema is derived from it (single source of truth).
- Registry: register (reject duplicate IDs), get, list, enable/disable, search by keyword and category, filter by enabled and permissions.
- `ToolContext`: run ID, conversation ID, abort signal, logger, clock. No access to the DB or secrets.

## Out of scope
Executing tools (P3-03), selecting tools per request (P3-06), MCP.

## Design
- Registry implements a `ToolCatalog` interface for the runtime. The runtime never imports a concrete tool.
- Metadata is serializable so MCP and dynamic tools fit later. Implementation is resolved separately.
- Tool IDs use dotted namespaces (`obsidian.search`). A single segment is also valid (see completion notes).

## Tasks
- [x] Types, `defineTool` helper, registry.
- [x] Tests: duplicate ID rejected, disabled tools hidden from the model-facing list, JSON Schema derivation, search ranking determinism.

## Acceptance criteria
- [x] Tools can be registered, searched, disabled and resolved by ID.
- [x] Disabling a tool takes effect immediately.
- [x] No tool receives more than the `ToolContext` contract.

## Verification
Unit tests only.

Spec refs: FR-004, §8.2, §8.3, §16.3.

## Completion notes

Done on 2026-12-03. Verification was unit tests and compile-time assertions only, as the PRD states. Nothing was run against the real gateway or an MCP server. Decisions and details: [ADR-0021](../../adr/0021-tool-definition-and-registry.md). Test counts and command output are in the completion report.

Deviations and clarifications:
- **Single-segment IDs are valid.** The PRD says dotted namespaces. The P3-06 `search_tools` tool has no dot, so a dot is not required. Segments are lowercase `[a-z][a-z0-9]*(_[a-z0-9]+)*` and `__` is rejected because it collides with the ADR-0010 wire encoding of `.`.
- **`name` is a display label.** The model sees the tool ID as the tool name. Spec 8.2 uses `id` and `name` without saying which one the provider receives.
- **`system.execute` is rejected** at validation, in line with the `anton-add-tool` skill.
- **`RiskLevel` and `Permission` live in `packages/domain`** (`tool-policy.ts`), not in `tool-registry`, because `policy` may import only `domain`.
- **`tool-registry` imports `domain` and `zod` only.** It does not import `policy`, although the boundary table allows it. Policy checks start in P3-03 and P5.
- **`ModelFacingTool` is a structural copy** of the provider `ToolDefinition`. The assignability check between the two is an obligation for the first package that sees both (P3-03, P3-04 or the P3-07 server wiring).
- **`apps/server` does not use the registry yet.** Wiring and the first real tool come with P3-07.
- **Hardening after review.** Invisible and format characters are rejected in all model-visible text, schema strings are bounded, a tool result is capped at 1,000,000 characters (`ToolOutputError` reason `output_too_large`), metadata is cloned before it is validated, the parsed input is a frozen deep copy, and `listForModel` requires `grantedPermissions`. Obligations for P3-03: hash the parsed input for approvals, enforce single use, check `enabled` right before `execute`, cap results per run. P3-06 must pass `enabledOnly` and `grantedPermissions` to `search`. P6 must add its own MCP registration entry.
- **Lint guard.** The package may not import any Node built-in (bare or `node:`) and may not use `process`, `Buffer`, `fetch` or `require`. Its `tsconfig.json` keeps `"types": ["node"]` because `AbortSignal`, `AbortController` and `TextEncoder` do not resolve with an empty list.
