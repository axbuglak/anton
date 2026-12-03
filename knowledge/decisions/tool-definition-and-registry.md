---
type: Decision
title: Tool definition and registry (P3-02)
description: "Tool metadata is serializable and separate from the implementation, the model sees the tool ID, the runtime gets a read-only catalog, a tool gets a five-field context, and risk and permission vocabulary lives in domain."
tags: [tools, registry, p3-02, security, limits, search]
generated: { by: agent/mcp, at: "2026-12-03T02:26:58Z" }
status: stable
---

ADR-0021. New package `@anton/tool-registry` (dependencies: `domain` and `zod` only). Unit-tested and not wired into `apps/server` yet. Nothing was run against the real gateway or an MCP server.

## Decisions
- `RiskLevel` and `Permission` (spec 9.3 list) live in `packages/domain/src/tool-policy.ts`, because `policy` may import only `domain`. `system.execute` is in the list but rejected at validation: Anton hosts no such tools.
- `ToolMetadata` is plain serializable data, normalized and deep-frozen by `validateToolMetadata`, the single entry for native and MCP tools (MCP descriptions and schemas get the same checks, including schema text). `ToolImplementation` has `parseInput` and `execute`, and `execute` takes a branded `ValidatedInput`. Tools built by `defineTool` also refuse an input their own `parseInput` did not produce (runtime guard); hand-built implementations have no such guard.
- Clone-then-validate: input is copied to plain data first, so getters, `toJSON` and sparse arrays cannot change between check and use. The implementation is captured once at `register` and frozen.
- Forbidden characters: control, format, surrogate, private-use, default-ignorable and filler characters are rejected in name, description, keywords, category and every string and key of `inputSchema`. Emoji with joiners are therefore rejected: descriptions are model-instruction text.
- Limits: schema 8192 bytes, depth 16, string values up to 1024 characters (`MAX_SCHEMA_STRING_LENGTH`), schema keys up to 128 characters (`MAX_SCHEMA_KEY_LENGTH`), description 1024, one tool result 1,000,000 characters (`MAX_TOOL_RESULT_CHARS`), 256 tools.
- `parseInput` returns the deep-cloned, frozen OUTPUT of the schema (defaults, coerce and transforms applied). The approval hash must cover it. It is replayable: single use belongs to P3-03. Do not use `.catch()` in a tool schema (it silently accepts invalid arguments).
- `execute` results are plain JSON, optionally checked against an `output` schema, cloned and frozen. A bad result throws `ToolOutputError` with a reason (`output_schema_mismatch`, `output_not_json`, `output_too_large`). It is a tool bug, not bad model arguments.
- Input schema derivation: Zod `toJSONSchema` with `io: "input"`, draft-7, unrepresentable and cycles throw, reused inline. Every object node must have `additionalProperties: false`, so authors write `z.strictObject` at every level. `$ref`, `$defs`, non-object roots and schemas over the depth or byte limit are rejected.
- The provider-facing tool name is the tool ID. `name` is a display label and is never sent to the model.
- ID rule: dot-joined lowercase segments `[a-z][a-z0-9]*(_[a-z0-9]+)*`, no `__` (collides with the ADR-0010 wire encoding of `.`), single segment allowed, wire length (ID length plus dot count) at most 64.
- `ToolCatalog` (read side) has no `register` or `setEnabled`; it is a compile-time type, not a runtime facade, so only `apps/server` may hold the registry. `register` accepts any valid native or mcp metadata (no mint brand). Enabled state lives in the registry. `resolve` is a snapshot: P3-03 checks `enabled` again right before execute.
- `listForModel` requires `grantedPermissions` (default deny; no real Set gives an empty list) and returns enabled, eligible tools as `{ name, description, inputSchema }`. `search` and `list` default to open.
- `ToolContext` is exactly `runId`, `conversationId`, `signal`, `logger`, `clock`; logger and clock are frozen facades. No db, secrets, registry or policy. `idempotencyKey` is deliberately absent.
- `ModelFacingTool` is a structural copy of the provider `ToolDefinition`. The assignability check belongs to the first package that sees both.
- Search: integer weights (ID and name 16, keyword 10, category 6, description 2; prefix match of 3 or more characters at half), ties broken by ID in code-unit order, `tokenize` and `scoreTool` exported for P3-06.
- Lint guard (`eslint.config.js`, tool-registry files including tests): vendor SDKs, every Node built-in (bare names as exact `paths` built from `builtinModules`, plus `node:*`) and the globals `process`, `Buffer`, `fetch`, `require` are errors. Checked with `eslint --stdin`. Timers and other globals are not covered. The package `tsconfig.json` keeps `types: ["node"]` because `AbortSignal`, `AbortController` and `TextEncoder` do not resolve with `[]`.

## Obligations
- P3-03: call `parseInput`, never cast to `ValidatedInput`; hash the parsed input for approvals; enforce single use; check `enabled` right before execute; treat `ToolOutputError` as a tool failure; frame results as untrusted and cap total result size per run.
- P3-04: pass `listForModel` output through unchanged.
- P3-06: reuse `tokenize` and `scoreTool`; call `search` with `enabledOnly` and `grantedPermissions`.
- P6: add a separate MCP registration entry that forces source mcp and risk high; MCP descriptions are untrusted prompt content.
- P5: risk that depends on arguments belongs to policy, not the tool.

# Related Concepts
- [Tool execution pipeline](../architecture/tool-execution-pipeline.md): the registry and catalog implement the resolve, validate and enabled steps
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): tool-registry dependencies, domain vocabulary and the lint guard
- [IBM gateway adapter: tool calling and structured output (P1-06)](gateway-adapter-tool-calling.md): tool IDs may not contain __ because the adapter encodes dots as __ and caps the wire name at 64
- [PRD roadmap and open items](../plan/prd-roadmap.md): P3-02 status and next PRD are tracked in the roadmap
- [Tool execution pipeline (P3-03)](tool-execution-pipeline.md): P3-03 discharges the ADR-0021 obligations: assignability check, single use, late enabled check, framing, per-run cap, and the idempotencyKey question.
