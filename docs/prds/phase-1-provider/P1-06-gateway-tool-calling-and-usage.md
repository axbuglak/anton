# P1-06 — Gateway adapter: tool calling and usage

**Phase:** 1 · **Depends on:** P1-05 · **Size:** M

## Goal
Translate canonical tools and tool results to and from the gateway format, and normalize usage metrics.

## Scope
- Map canonical tool definitions (id, description, JSON schema) to the gateway format.
- Parse tool-call requests (complete and streamed deltas) into canonical tool calls, including multiple calls if supported.
- Map tool-result messages back for the continuation request.
- Normalize usage (input/output tokens, cost if provided) on both `generate` and `stream`.
- Structured output and image input only if the P1-03 ADR confirms support; otherwise capabilities say `false`.

## Out of scope
Deciding which tools to send (P3-06). Executing tools (P3).

## Design
- Tool name mapping: provider-safe names may differ from internal IDs such as `obsidian.search`. Keep a reversible mapping inside the adapter. The runtime only sees internal IDs.
- Unknown tool names returned by the model are surfaced as-is for the runtime to reject. The adapter does not authorize anything.

## Tasks
- [ ] Tool schema mapper and reversible name mapper, with tests.
- [ ] Tool-call parser (sync and streamed deltas).
- [ ] Usage normalizer.
- [ ] Conformance: tool round trip, multi-tool, usage, structured output / image (if declared).

## Acceptance criteria
- A fixture-driven tool round trip passes: request, tool call, result, final text.
- Malformed tool-call JSON from the model produces a typed error or a flagged invalid call, never a crash.
- Usage is present and consistent in both modes.

## Verification
Live opt-in test: ask the real model to call a trivial `echo` tool and confirm the continuation.

Spec refs: FR-004, §5.3, §5.8, §6.8.
