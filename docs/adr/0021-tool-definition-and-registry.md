# ADR-0021: Tool definition and registry

- Status: Accepted
- Date: 2026-12-03

## Context

Spec 8.1 to 8.3 requires one application-owned catalog for native and MCP tools, with metadata, search, filtering, enable and disable, and duplicate rejection. P3-02 builds that catalog. P3-03 (execution pipeline), P3-04 (the agent loop), P3-06 (`search_tools`), P3-07 (the first real tools and server wiring) and P6 (MCP) all depend on its shape, so a mistake here spreads.

Constraints from earlier decisions:

- `policy` may import only `domain` ([00-target-architecture](../prds/00-target-architecture.md)). The risk and permission vocabulary must therefore sit in a package both can import.
- The gateway adapter encodes `.` in a tool name as `__` and allows at most 64 characters after encoding ([ADR-0010](0010-ibm-gateway-tool-calling-and-structured-output.md)). A tool ID that contains `__` would collide with an encoded dotted ID.
- `tool-registry` may not import `model-providers`, so it cannot reuse the provider `ToolDefinition`.
- Tool descriptions and MCP metadata are text the model reads, so they are untrusted prompt content ([09_SECURITY_AND_APPROVALS](../09_SECURITY_AND_APPROVALS.md), CLAUDE.md security rules).
- Spec 8.2 shows `id` and `name` without saying which one the provider receives.
- No database, secrets or config may reach a tool (PRD scope). The `anton-add-tool` skill forbids `system.execute` tools.

Not known at the time: the real gateway and any MCP server were not called. Everything here is verified by unit tests and compile-time assertions only.

## Decision

### Package and dependencies

A new package `@anton/tool-registry`. Its runtime dependencies are `@anton/domain` and `zod`, and nothing else. It does not import `policy`, although the boundary table allows it, because P3-02 has no policy decision to make. Lint (`eslint.config.js`, override for `packages/tool-registry/**/*.ts`, tests included) enforces three things there. It bans vendor SDK imports. It bans every Node built-in module, both bare (`fs`, `child_process`, `fs/promises`) and `node:`-prefixed: the bare names come from `builtinModules` in the config file and are listed as exact `paths` (as glob patterns they match on the last path segment, and `domain` is a deprecated built-in, so `@anton/domain` would be banned too), and `node:*` is a pattern. It bans the ambient globals `process`, `Buffer`, `fetch` and `require`. Verified by linting snippets through `eslint --stdin` under a tool-registry filename: each of `import fs from "fs"`, `"child_process"`, `"node:fs"`, `process.env`, `Buffer.from` and `fetch` is an error, and a file importing only `zod` passes. Not covered: other ambient globals (timers, `globalThis`, `Function`, `eval`) and dynamic `import()` of a computed name. The package does not need any of the banned names today, and no test imports a Node built-in, so tests get no exemption.

`tsconfig.json` of the package keeps `"types": ["node"]`. With `"types": []` typecheck fails, because `AbortSignal`, `AbortController` and `TextEncoder` do not resolve (the lib setting has no DOM). The ambient Node typings are therefore needed for those three names only. The lint ban, not the type setting, is what keeps Node APIs out.

`apps/server` does not use the package yet. Wiring comes with P3-07.

### Risk and permission vocabulary lives in `domain`

`RISK_LEVELS` (`low`, `medium`, `high`), `PERMISSIONS` (the spec 9.3 list) and their types are in `packages/domain/src/tool-policy.ts`. Reason: `policy` (P5) must read the same vocabulary and may import only `domain`. Putting it in `tool-registry` would force `policy` to import `tool-registry`, which the boundary table forbids.

`system.execute` is in the list because spec 9.3 names it, but `validateToolMetadata` rejects it. Anton does not host tools that execute system commands (`anton-add-tool` skill), so a definition that asks for it fails with `invalid_tool_definition`. This is a hard stop in the registry, not a policy decision.

### Metadata and implementation are separate

`ToolMetadata` is plain data: `id`, `name`, `description`, `inputSchema` (JSON Schema), `risk`, `permissions`, `timeoutMs`, `enabled`, `source` (`native` or `mcp`), `version`, optional `category` and `keywords`. A compile-time assertion checks that it has no function field and is assignable to JSON. `ToolImplementation` is `parseInput(raw)` plus `execute(input, context)`. A `DefinedTool` pairs the two. MCP tools (P6) can build metadata at runtime and attach a generic implementation.

`validateToolMetadata` is the one entry point for every registration, native or later MCP. It returns a normalized, deep-frozen copy: permissions sorted and unique, keywords lowercase, sorted and unique, `name` defaulting to the ID, `version` defaulting to `1.0.0`. Errors are `ToolRegistryError` with a fixed message that never echoes the input.

### Forbidden characters and clone-then-validate

Name, description, keywords, category and every string and every key inside `inputSchema` reject these characters: control, format (including bidi controls, zero-width characters and tag characters), surrogate, private-use, default-ignorable (including variation selectors) and filler characters (Hangul and Braille blanks). Emoji sequences with a zero-width joiner or a variation selector are therefore rejected too. This is deliberate: descriptions and schema text are model-instruction text, and an invisible character is a way to hide instructions from the human who reviews them. A tool author who wants an emoji writes a plain word.

Validation never trusts the object it was given. `validateToolMetadata` first copies the input into plain data (so a getter, a `toJSON`, a proxy or a sparse array is evaluated once and cannot return something else on a second read), and then validates and freezes that copy. The registry captures the implementation (`parseInput` and `execute`) once at `register`, freezes it, and calls the captured functions afterwards, so changing the original object later has no effect.

MCP descriptions and schemas (P6) are validated by the same `validateToolMetadata`, so they get the same character and size rules, including the text content of the schema.

### The provider-facing name is the tool ID

The model sees `id` as the tool name. `name` in the metadata is a display label for clients and is never sent to the model. Spec 8.2 conflates them. Splitting them means the model-facing name has one source and the adapter's per-request table (ADR-0010) maps exactly one string per tool.

### Tool ID rule

An ID is one or more segments joined by dots. Each segment matches `[a-z][a-z0-9]*(_[a-z0-9]+)*` (lowercase, digits, single underscores inside). Consequences:

- `__` can never appear, so an ID cannot collide with the ADR-0010 wire encoding of `.`.
- A single segment is valid. This deviates from the PRD wording "dotted namespaces": the P3-06 `search_tools` tool has no dot and is a deliberate case.
- The wire length, which is the ID length plus the number of dots (each `.` becomes two characters), must be at most 64 (`MAX_TOOL_ID_WIRE_LENGTH`). The adapter would reject a longer name, so the registry rejects it first, at registration, not in the middle of a run.

### Registry and catalog

`ToolCatalog` is the read side for the runtime: `get`, `resolve`, `list`, `search`, `listForModel`. `ToolRegistry` extends it with `register` and `setEnabled` and is held only by the composition root. A compile-time assertion checks that `ToolCatalog` has no `register` or `setEnabled`, so the runtime and, through it, the model cannot add a tool or change its state.

- Enabled state is held by the registry, not in the metadata object. The registry builds two frozen metadata variants at registration (enabled and disabled) and returns the one that matches the current flag. `setEnabled` therefore takes effect on the next read, and a metadata object a caller already holds never changes under them.
- `get` and `resolve` return disabled tools so the pipeline can report a precise rejection. A `resolve` result is a snapshot: a tool disabled after it was resolved is still in the caller's hands. P3-03 must therefore check `enabled` again as late as possible, right before `execute`, and not rely on the earlier lookup.
- `listForModel` returns enabled tools only and requires `grantedPermissions` (default deny): a tool is eligible only when every permission it requires is in the set, and an empty set offers only tools that require nothing. A call without a real `Set` (possible only from untyped JS) returns an empty list. An optional `ids` list narrows the result.
- `search` and `list` default to open: with no filter they return disabled tools and tools whose permissions are not granted. The model-facing search tool (P3-06) MUST pass `enabledOnly` and `grantedPermissions`, otherwise it would show the model tools it cannot call.
- `setEnabled` accepts a boolean only. `register` rejects a non-object argument. Both fail with `invalid_tool_definition`.
- `register` accepts any valid `native` or `mcp` metadata. There is no mint brand, so registering `native` is a trusted composition-root concern: only `apps/server` holds the registry. P6 MUST add a separate MCP registration entry that forces `source: "mcp"` and `risk: "high"` rather than letting an MCP adapter call `register` with its own claims.
- The read-only `ToolCatalog` is a compile-time type, not a runtime facade. The registry object itself is a `ToolCatalog` at runtime, so a holder that casts it could call `register`. The protection is that only `apps/server` holds the registry and passes the narrower type on.
- `listForModel` returns `ModelFacingTool` values (`name` = the tool ID, `description`, `inputSchema`) and nothing else. The model does not see risk, permissions, timeout or version.
- The registry rejects a duplicate ID (`duplicate_tool_id`), a registration beyond `MAX_TOOLS` (`registry_full`), an incomplete implementation and an unknown ID in `setEnabled` (`unknown_tool`). It uses a `Map`, so IDs such as `__proto__` are plain keys.
- `list` and `search` results are sorted by ID using plain code-unit comparison, never `localeCompare`, so the order does not depend on the locale.

### `ModelFacingTool` is a structural copy

`ModelFacingTool` has the same three fields as the provider `ToolDefinition` (`name`, `description`, `inputSchema`). It is declared in `tool-registry` because that package may not import `model-providers`. A compile-time assertion pins its key set, but the assignability check between the two types belongs in the first package that sees both. Obligation: P3-03, P3-04 or the P3-07 server wiring adds that check (a type assertion or a contract test). Until then drift between the two is possible and caught only by hand.

### ToolContext has five fields

`ToolContext` is `runId`, `conversationId`, `signal`, `logger`, `clock`, and nothing else: no database, no secrets, no config, no registry and no policy. `createToolContext` copies exactly those five fields and freezes the result, so a caller that passes extra properties cannot leak them to a tool. The logger and the clock are frozen facades that expose only their methods, so each is bound to the original once, so a tool cannot reach the object behind it or replace a method. The signal is passed by identity so an abort reaches the tool. The logger accepts structured fields only (`JsonObject` plus a message), so a tool cannot log a free-form string by accident. If a tool needs a service, it gets it injected when it is built, not through the context.

`idempotencyKey` is deliberately not in the context. The pipeline records execution intent with an idempotency key (step 7 of the pipeline), but whether a tool needs to see it is a P3-03 question. P3-03 owns amending the contract, with its own tests.

### Input validation produces a branded value

`ToolImplementation.parseInput(raw)` (a primitive or a non-object raw value is rejected as an issue, not thrown) returns `{ ok: true, value: ValidatedInput }` or `{ ok: false, issues }`. `ValidatedInput` is a branded type with a `unique symbol` field, and `execute` accepts only that type. Only `parseInput` can produce one, so at compile time `execute` cannot be called with raw model output.

`defineTool` also enforces this at runtime for the tools it builds: it remembers each value its own `parseInput` returned (a `WeakSet`), and `execute` throws `ToolRegistryError("invalid_tool_definition")` for anything else, such as a value forged with a cast or taken from another tool. P3-03 must still call `parseInput` and must not cast, because a hand-built `ToolImplementation` (for example MCP, P6) has no such guard.

The `value` is the output of the Zod schema, not the raw model JSON: defaults, `z.coerce` and transforms are applied. It is deep-cloned and deep-frozen, so neither the tool nor a later reader can change what the policy and approval saw. The approval hash (P3-03, P5) must be computed over this parsed value. `ValidatedInput` is replayable: the same value can be passed to `execute` twice. Single-use of an approved call is owned by P3-03, not by this package.

Caveat for tool authors: `z.coerce.*` and `.catch()` make the parsed value looser than the schema shown to the model. `.catch()` in particular silently accepts an invalid value and substitutes the fallback, so the model is never told its argument was wrong. Do not use `.catch()` in a tool schema. `defineTool` does not detect it, because the derived schema (`io: "input"`) does not show it.

Issues from `parseInput` carry a schema path and a fixed message built from the issue code, never Zod's own message and never the rejected value. At most 10 issues are returned, messages are cut to 200 characters, and a path segment that is not a short plain identifier becomes `?`, so a model-supplied object key is not echoed. A refinement or transform that throws becomes one fixed issue.

`execute` returns plain JSON only. The result may be checked against an optional `output` schema, is then cloned and deep-frozen, and a failure throws `ToolOutputError` with a fixed message and a `reason`: a schema mismatch, a non-JSON result (a class instance, `NaN`, a cycle, depth over 64), or `output_too_large` when the serialized result exceeds `MAX_TOOL_RESULT_CHARS` (1,000,000 characters). That error is a tool bug, not a bad definition and not bad model input, so P3-03 maps it to an internal tool failure and not to a model-visible argument error.

### Input schema derivation

`defineTool` takes a Zod object schema and derives the JSON Schema from it once, so the schema the model sees and the schema `parseInput` enforces are the same. `deriveInputSchema` calls `z.toJSONSchema` with `io: "input"`, `target: "draft-7"`, `unrepresentable: "throw"`, `cycles: "throw"` and `reused: "inline"`, then removes `$schema`. Then it rejects:

- a root that is not `type: "object"`;
- any object node whose `additionalProperties` is not `false`. Zod emits `false` for `z.strictObject` and `.strict()` only. A plain `z.object` emits no `additionalProperties`, and `z.looseObject`, `.passthrough()`, `.catchall()` and `z.record` emit something else, so all of them are rejected. A tool author writes `z.strictObject` at every level, and `parseInput` then rejects extra model-supplied keys;
- any `$ref`, `$defs` or `definitions`. Shared schemas are inlined (`reused: "inline"`), never referenced;
- anything Zod cannot represent (`Date`, `Map`, `bigint`, a function, `z.custom`, `undefined`, `NaN`) and cycles;
- schemas over `MAX_SCHEMA_DEPTH` or `MAX_INPUT_SCHEMA_BYTES`.

The error is always `ToolRegistryError("invalid_tool_definition")`; Zod's message is not passed on. These errors surface when the tool is defined, not when the model first calls it.

With `io: "input"` the schema shows the shape before parsing, so `.transform` and `.refine` are not visible to the model and do not fail the derivation (verified by running `deriveInputSchema`). They still run in `parseInput`. A `.default(x)` appears in the schema as `default`. The same JSON-only, depth and byte bounds are applied to hand-built and MCP schemas by `validateToolMetadata`.

### Search ranking

`search` filters first (enabled, category, permissions), then scores. `tokenize` lowercases, folds diacritics (NFKD, combining marks removed, `ß` becomes `ss`), splits on anything that is not a letter or digit (so `obsidian.create_note` gives `obsidian`, `create`, `note`), and removes duplicates. For each query term a tool gets the score of every field the term matches. Weights are integers, doubled so that a prefix match at half the exact weight stays an integer:

| Field              | Exact match | Prefix match (term of 3 or more characters) |
| ------------------ | ----------- | ------------------------------------------- |
| ID and name tokens | 16          | 8                                           |
| Keywords           | 10          | 5                                           |
| Category           | 6           | 3                                           |
| Description        | 2           | 1                                           |

A score of 0 is not a hit. At most 32 query terms count. Hits are sorted by score descending, then by ID using code-unit comparison, so the order is deterministic. With no query text, every candidate is returned with score 0 in ID order. `limit` is a clamp: a fraction is rounded down, and a value below 1 or `NaN` returns nothing (fail closed). The tokenizer and scorer are exported so P3-06 reuses them for `search_tools` and does not write a second ranking.

### Limits

| Limit                      | Value   | Reason                                                                 |
| -------------------------- | ------- | ---------------------------------------------------------------------- |
| `MAX_TOOL_ID_WIRE_LENGTH`  | 64      | The gateway adapter rejects longer wire names (ADR-0010)               |
| `MAX_DESCRIPTION_LENGTH`   | 1024    | The description is prompt text on every request, so it is bounded      |
| `MAX_INPUT_SCHEMA_BYTES`   | 8192    | The schema is sent on every request; an MCP schema could be huge       |
| `MAX_SCHEMA_DEPTH`         | 16      | Bounds recursion in every walker over the schema                       |
| `MAX_TIMEOUT_MS`           | 120000  | A single tool call cannot hold a run for more than two minutes         |
| `MAX_TOOLS`                | 256     | Bounds registry memory and search cost                                 |
| `MAX_KEYWORDS`             | 16      | Bounds the metadata a tool author can stuff into search                |
| `MAX_KEYWORD_LENGTH`       | 32      | Same                                                                   |
| `MAX_SCHEMA_STRING_LENGTH` | 1024    | Longest string value inside an input schema (description, enum member) |
| `MAX_SCHEMA_KEY_LENGTH`    | 128     | Longest object key inside an input schema                              |
| `MAX_TOOL_RESULT_CHARS`    | 1000000 | Bounds one tool result before it is cloned and handed to the runtime   |

An object key in a schema may be at most `MAX_SCHEMA_KEY_LENGTH` (128) characters. The schema walk also counts nodes and total characters against the 8192 budget, so a wide schema fails before it is serialized.

Name length is capped at 100 characters in `tool-metadata.ts`.

### Obligations for later PRDs

- **P3-03:** Call `parseInput` and never cast to `ValidatedInput`. Treat `ToolOutputError` (any reason) as a tool failure, not as bad arguments. Compute the approval hash over the parsed input. Enforce single-use of an approval, since `ValidatedInput` is replayable. Check `enabled` again immediately before `execute`. Frame tool output as untrusted data. `MAX_TOOL_RESULT_CHARS` bounds a single result only, so P3-03 must also cap the total size of results kept per run. Resolve each model-requested name against the set offered in this turn (see the pipeline concept). Add the `ModelFacingTool` to provider `ToolDefinition` assignability check if P3-03 is the first package that sees both. Decide whether the context needs an idempotency key and amend `ToolContext` with tests if so.
- **P3-04:** Pass `listForModel` output through to the provider unchanged. The loop reads the catalog, never the registry.
- **P3-06:** Reuse `tokenize` and `scoreTool` for `search_tools`. Do not add a second ranking.
- **P6 (MCP):** Registration goes through a separate entry that forces `risk` to `high` and `source` to `mcp` (the registry has no mint brand, so `register` itself trusts its caller). MCP tool descriptions and schemas are untrusted prompt content and are validated by the same `validateToolMetadata`. Anything beyond that (server trust, naming prefix per server) is decided in P6.
- **P5 (policy):** A risk that depends on arguments (a light is medium, a door unlock is high) is decided in policy, not in the tool. The `risk` in metadata is only the default tier.

### What the model can and cannot do

The model can request a call by ID. It cannot enable a tool, change its risk, register a tool or widen the context: the catalog the runtime holds has no write methods, and the context has no registry or policy. Which tools exist and what they require is decided by the composition root.

## Alternatives

- **A class hierarchy per tool** (an abstract `Tool` base class). Rejected: it mixes metadata with behavior, cannot be serialized, and MCP tools would need a fake subclass. A plain metadata object plus an implementation interface is simpler and fits first-class functions.
- **Zod schema stored in the metadata.** Rejected: a Zod schema is not serializable, so MCP and dynamic tools could not share the shape. The Zod schema stays in `defineTool` and only the derived JSON Schema is stored.
- **Metadata and implementation in one object** (the shape sketched in spec 8.2). Rejected: the spec itself says to separate them for MCP, and the model-facing list and the API must never carry functions.
- **`RiskLevel` and `Permission` inside `tool-registry`.** Rejected: `policy` may import only `domain`, so it would have to import `tool-registry` for two enums, which inverts the dependency rule.
- **Importing the provider `ToolDefinition` in `tool-registry`.** Rejected: `tool-registry` may not import `model-providers`. The cost is a structural copy and an assignability check owed later (see above).
- **Using `name` as the provider-facing name.** Rejected: a free-text display label cannot be encoded safely and would give two names per tool.
- **Dotted IDs only.** Rejected: `search_tools` has no dot, and a dot adds no safety. The segment rule, the `__` ban and the wire length cap carry the safety.
- **Enabled flag inside shared metadata objects, mutated in place.** Rejected: a metadata object a caller holds would change under them, and deep-frozen metadata could not be shared. Two frozen variants per tool avoid both.

## Consequences

- Easier: P3-03 and P3-04 depend on two small interfaces (`ToolCatalog`, `ToolContext`) and never import a concrete tool. A tool author writes one Zod schema and one function.
- Easier: MCP tools can reuse `validateToolMetadata` and the registry unchanged.
- Harder: `ModelFacingTool` can drift from the provider `ToolDefinition` until the assignability check exists. This is a recorded obligation.
- Harder: derived schemas reject non-strict objects and Zod features that cannot be represented (`Date`, `z.custom`, a function). The tool author writes `z.strictObject` everywhere and sees a definition-time error, not a runtime one.
- The registry is in memory and not persisted. Enabling or disabling a tool lasts until the process restarts. A persisted enable switch comes with the settings and integration PRDs.
- `ValidatedInput` is a compile-time guarantee. Tools built by `defineTool` also refuse an input their own `parseInput` did not produce, but any other implementation has no such guard, so P3-03 must always go through `parseInput`.
- Revisit when MCP lands (P6): server-prefixed IDs may need a longer segment grammar or a lower per-server length cap.
- Known unverified: nothing was run against the real gateway or an MCP server. The 64-character wire limit and the `__` encoding come from ADR-0010, which is itself mock-verified.
