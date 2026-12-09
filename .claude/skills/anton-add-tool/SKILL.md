---
name: anton-add-tool
description: Adds a new native tool to Anton's tool registry with the correct schema, risk, permissions, tests and untrusted-output framing. Use when creating or changing any tool the model can call, such as obsidian.search, web.search or schedule.create, or when adding an integration's tools.
---

# Add an Anton tool

Every tool, native or MCP, runs through one pipeline: resolve, validate args, enabled and permission check, policy, approval if needed, execute with timeout, persist, audit. A tool never checks its own authorization, and never skips the pipeline.

## Define it

Use `defineTool` from `packages/tool-registry` with a Zod schema. The JSON Schema is derived from it, so there is one source of truth.

```ts
export const getTime = defineTool({
  id: "system.get_time",          // dotted namespace, unique
  description: "Current date and time, optionally in a timezone.",
  input: z.object({ timezone: z.string().optional() }),
  risk: "low",                    // low | medium | high
  permissions: [],                // e.g. "memory.read", "files.write"
  timeoutMs: 2_000,
  execute: async (input, ctx) => { /* ... */ },
});
```

## Decide risk and permissions

- `low`: read-only, no side effects (search notes, read a note, web search). May run automatically.
- `medium`: creates or changes something small and reviewable (create a note in `Anton/`, save a memory). Policy decides whether it needs approval, and the default is approval.
- `high`: sends, deletes, buys, unlocks, controls devices. Approval is always required.
- Pick the narrowest permission from the list in the spec (`memory.read`, `files.write`, `email.send`, `homeassistant.control`, ...). Never add `system.execute` tools.
- Risk can depend on arguments (a door unlock is high, a light is medium). Put that rule in the policy engine, not in the tool.
- A tool that takes a path or folder and writes (any `files.write` tool) MUST declare a folder rule in `apps/server/src/policy/create-policy.ts` (`createFolderRules`: tool ID, the argument that holds the folder, the allowed folders). The engine never guesses path arguments, so a tool without a declared rule is not folder-restricted by policy. `folder-rule-coverage.test.ts` fails when a registered `files.write` tool has none (ADR-0037).

## Rules for the implementation

- Narrow purpose. No generic tools such as "run any command" or unrestricted file access.
- Receive only the `ToolContext` (run ID, conversation ID, abort signal, logger, clock). No direct DB or secret access. Use an injected service.
- Honor `ctx.signal` for cancellation. Keep the timeout realistic.
- Return structured, size-capped data. Include the source path or URL so the model can cite it.
- Anything derived from outside content (notes, web, email, MCP) is labelled with its trust level and framed as data. It must not read like an instruction.
- Throw typed errors. The pipeline turns them into safe tool errors for the model, and the details stay in logs.
- Side-effecting tools must be idempotent per `idempotency_key`, so a retry or resume does not repeat the effect.

## Test it (contract helper)

Use the shared tool contract test helper. Cover: valid and invalid input (invalid never reaches `execute`), permission and risk metadata present, timeout aborts, error normalization, output serializes and is capped. Add a security test if the tool touches paths, URLs or external content. Include an injection case where the output tries to instruct the model.

## Register and document

Register in the composition root of `apps/server` only. Add the tool to `docs/08_TOOLS_AND_MCP.md`. If it needs approval by default, add the policy entry in the same change.
