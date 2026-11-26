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
- Tool IDs use dotted namespaces (`obsidian.search`).

## Tasks
- [ ] Types, `defineTool` helper, registry.
- [ ] Tests: duplicate ID rejected, disabled tools hidden from the model-facing list, JSON Schema derivation, search ranking determinism.

## Acceptance criteria
- Tools can be registered, searched, disabled and resolved by ID.
- Disabling a tool takes effect immediately.
- No tool receives more than the `ToolContext` contract.

## Verification
Unit tests only.

Spec refs: FR-004, §8.2, §8.3, §16.3.
