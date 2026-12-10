# ADR-0045: MCP tools in the registry

- Status: Accepted
- Date: 2026-12-10

## Context

P6-01 (ADR-0044) connects to configured MCP servers and discovers their tools. P6-02 makes those tools callable by the model. A server is third-party code: its tool names, descriptions, schemas and output are untrusted data, and it must not be able to choose its own risk, permissions or identity.

## Decision

- **One path.** Every MCP tool is a `DefinedTool` registered with `registry.register`, so it passes the same metadata validation as a native tool, and every call goes through the one pipeline (resolve, validate, enabled, permissions, policy, approval, execute with timeout, persist, audit). The implementation only forwards validated arguments to `McpClientManager.callTool`. There is no second execution path.
- **Identity.** The ID is `mcp.<server>.<tool>`, rebuilt from sanitized segments (lowercase letters, digits, single underscores; wire length at most 64). A server tool named `system.get_time` becomes `mcp.<server>.system_get_time`, so it cannot collide with a native ID. Names that fold to the same ID (`a-b` and `a_b`) are both dropped, so a server cannot choose which one a call reaches. An ID already held by a native tool or another server is never overwritten. Server ids that share a segment (`a-b`, `a_b`) are refused in config.
- **Risk and permissions are local.** A new `tools` map per server in the user-owned config file gives, per raw tool name, `risk`, `permissions` (never `system.execute`) and `enabled`. A tool with no entry is `high` risk with no permissions. `trust` is informational and lowers nothing. `source` is forced to `mcp`. Nothing from the server (annotations, hints, extra fields) is read for these.
- **Default high risk.** The policy engine denies high risk unless the user's policy file sets `highRiskEnabled: true` (ADR-0037), and then it requires approval through the P5 flow. So the default install can discover MCP tools but cannot run an unconfigured one. A user who wants a tool to run freely declares it `low` in the MCP config and, if needed, allows it in the policy file. The summary shown in an approval for an MCP tool is the fixed head only (tool name, risk): no argument is shown in the stored summary; the exact arguments come from the paused call in the approval detail (ADR-0040).
- **Untrusted text.** The description is cleaned (hidden and bidi characters replaced, whitespace collapsed), capped at 400 characters and prefixed with a fixed label (`External MCP tool from server "x". Unverified description from the server:`). Descriptions and titles inside the schema are cleaned and capped at 200; `$comment`, `examples`, `default` and `$schema` are dropped.
- **Schema (allowlist).** The server schema must be an object schema built only from: `type` (incl. nullable lists), `properties` (identifier-like names, max 64), `required`, `items`, `enum`, `const`, `description`, `title`, `additionalProperties: false`, numeric and length bounds, a short `format` list, and `anyOf`/`oneOf`/`allOf` of cleaned schemas. Any other keyword (`pattern`, `$ref`, `dependencies`, `dependentSchemas`, `contentSchema`, `x-*`, ...) makes the tool not offered; `$schema`, `$comment`, `default` and `examples` are dropped. Enum and const strings are cleaned and capped at 100 characters. Every object is closed. The cleaned schema is the only one both the model and the validator see; validation uses Zod's `fromJSONSchema` and the result is copied into plain JSON and frozen, so what is hashed for an approval is what the server receives. Issue text is fixed and never repeats a value.
- **Re-discovery.** The manager notifies on every change of a server's tool list (connect, loss, call-timeout drop, runtime disable). The provider diffs by a SHA-256 fingerprint of ID, description, cleaned schema, risk, permissions and timeout. Removed tools are unregistered (`ToolRegistry.unregister`, new, refuses native tools). A changed tool is replaced under the same ID with a bumped patch version (`1.0.N`) and is logged as a changed definition. The registry remembers an enabled flag set with `setEnabled`, so a tool switched off stays off across unregister and register. Folded-id collisions count locally disabled tools too.
- **Approvals across a definition change (revised after review).** An approval binds to the tool ID and the SHA-256 of the canonical PARSED arguments (ADR-0038), not to the definition. Provider memory is not trusted: a disconnect, call timeout, runtime disable or restart drops it while approval rows persist. Recording a fingerprint at approval time would need a migration and P5 changes, so the fallback applies: the provider revokes every open (pending or approved) approval of a tool id on EVERY removal and BEFORE every registration, including the first after a restart and a reconnect with an identical definition. A tool that goes away or comes back loses its approvals and the user re-approves. If the revoker throws, only that tool stays unregistered (fail closed), the log carries the closed code `approval_revoke_failed` and the error class, never the message. Without a revoker nothing is registered. The revoker queries by tool id (`ApprovalRepository.listOpenByTool`, no row limit) and the wiring logs counts only. Arguments are also re-validated against the new schema at execution time because `resolve` is read live.
- **Disable.** A server not enabled in config registers nothing. `McpClientManager.disableServer` (runtime) closes the connection, cancels retries and empties `tools()`; the change notification unregisters its tools synchronously, before the call returns. A connection loss does the same, so tools of a dead server are never offered. The config file stays the only way to turn a server back on.
- **Output.** The result is returned as `{ text, isError, truncated }` and framed as untrusted data by the existing pipeline frame. It is capped by `maxOutputChars` (ADR-0044) and the run budget.
- **Discovery.** Tools carry category `mcp` and keywords from the ID, so `search_tools` and the selector see them like any tool, subject to granted permissions and the offered cap.
- **Logs.** Server id, tool id, counts and rejection codes only.

## Alternatives

- Trusting MCP `annotations.readOnlyHint` for risk: rejected, the server is the party being constrained.
- A bespoke execution path for MCP: rejected, it would skip policy, approval and audit.
- A JSON Schema validator dependency (Ajv): rejected, Zod 4 already converts JSON Schema and is in the workspace.
- Binding approvals to a schema hash in the approval record: needs a migration; revoking on redefinition gives the same guarantee with no schema change.

## Consequences

- `integrations/mcp` now depends on `domain` and `tool-registry` (allowed by the import table).
- `ToolRegistry` gains `unregister`; the read-only `ToolCatalog` does not.
- The HTTP transport and a real third-party server remain unverified (stdio fixture only).
- A server that rotates its definition on every connect would keep revoking approvals; this is intended.
- Tool registration happens after the server starts listening, so the first moments after boot have no MCP tools.
