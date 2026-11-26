# P6-02 — MCP tools in the registry

**Phase:** 6 · **Depends on:** P6-01, P3-02, P5-01 · **Size:** M

## Goal
MCP tools appear in the normal tool registry and run through the same validation, policy, approval and audit pipeline as native tools.

## Scope
- Map each discovered MCP tool to `ToolMetadata`: ID `mcp.<server>.<tool>`, description, JSON Schema from the server, source `mcp`, server ID and version.
- `ToolImplementation` that forwards the call to `McpClientManager`. There is no separate execution path.
- Risk and permissions are assigned by local policy config per server and tool, never trusted from the server. Unconfigured MCP tools default to `high` risk, so approval is required.
- Re-discovery on reconnect. Removed tools are unregistered, and changed schemas are flagged and re-validated.
- Tool discovery (P3-06) sees MCP tools like any other.

## Out of scope
Failure isolation and trust handling in depth (P6-03). UI (P6-04).

## Design
- The registry is source-agnostic. MCP is one more provider of `ToolMetadata` (**Adapter**).
- Server-supplied descriptions are treated as untrusted text. They are length-capped and shown to the model in a labelled form (see P6-03).

## Tasks
- [ ] Mapper and implementation wrapper.
- [ ] Per-server policy config with the safe default.
- [ ] Tests: ID namespacing and collisions, unconfigured tool needs approval, schema change detected, a disabled server hides its tools.

## Acceptance criteria
- MCP tools appear through the normal registry.
- They cannot bypass argument validation or policy.
- Disabling a server removes its tools immediately.

## Verification
Chat with the fixture server: call a tool, see the approval for the default high risk.

Spec refs: §8.1, §8.3, §8.5, §16.3.
