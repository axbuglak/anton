# P3-07 — First native tools

**Phase:** 3 · **Depends on:** P3-03, P3-06 · **Size:** S

## Goal
Ship two or three harmless tools that prove the pipeline end to end and serve as the template for every later tool.

## Scope
- `system.get_time`: current time with an optional timezone argument.
- `system.echo`: development-only and disabled in production config. Used by live tests.
- `search_tools` (from P3-06) registered as essential.
- A tool-authoring guide at `docs/08_TOOLS_AND_MCP.md`: how to add a tool, the risk and permission fields, the test checklist.
- A reusable tool contract test helper (spec §18.1): input validation, permission metadata, timeout, error normalization, output serialization.

## Out of scope
Memory and Obsidian tools (P4), web search (P4-10).

## Design
- Each tool is one small file exporting a `defineTool` result, with a colocated test using the contract helper.
- Risk is `low` for all of them, with no side effects.

## Tasks
- [x] Implement the tools and register them in the composition root.
- [x] Contract test helper and tests for each tool.
- [x] Write the authoring guide.
- [ ] Manual chat test against the real gateway (pending, `docs/live-checks.md`).

## Acceptance criteria
- Asking "what time is it" in chat triggers `system.get_time` and the model answers from the result (verified with the fake provider; the live check is pending).
- The contract helper is reusable by later tool PRDs.

## Verification
Manual chat test against the real gateway.

Spec refs: §8.4, §16.7, §18.1.
