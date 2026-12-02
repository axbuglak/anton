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

## Result
Built and tested against a local mock gateway that replays the P1-03 fixtures and scripted replies. Decisions, the obligations for the P3 runtime and P5 policy layers, and the open live checks are in [ADR-0010](../../adr/0010-ibm-gateway-tool-calling-and-structured-output.md). The real gateway has **not** been called. Only synchronous tool-call samples were captured live (P1-03), so the **streamed tool-call fixtures are synthetic**.

Capabilities after this PRD: `toolCalling`, `parallelToolCalls` and `structuredOutput` are true, and `imageInput` stays false. The conformance suite has 14 cases (new case 14, "streamed tool calls"), and the IBM adapter skips only "image input".

Deviations, all recorded in the ADR:
- **Usage on streams.** The acceptance line "usage is present and consistent in both modes" is met as "on `generate`, and on streams only if the gateway emits it". Streams carry no usage chunk (ADR-0007) and `stream_options.include_usage` is still not sent, because no live probe has shown that the gateway accepts it. Follow-up: probe it in P1-07, and if accepted, send it and switch the conformance `streamUsage` opt-in back to `"required"`.
- **Invalid tool-call JSON is a typed `MalformedResponseError`, not a flagged invalid call.** The canonical `ToolCall` has no invalid flag. A flagged call is a possible P3 contract change.
- **Tool names.** `.` is always encoded as `__` through a per-request reversible table, so the ADR-0007 open item about dotted names is moot. A name that fails the allowlist `[A-Za-z0-9._-]` or the 64-character limit is refused when sent and is a `MalformedResponseError` when returned.
- **Complete tool calls are released at `[DONE]`**, not when each call closes, so a stream that fails later never exposed a call a consumer could act on.
- **Tool errors have no wire flag.** A result with `isError` is sent with the prefix `Error: ` in its text.
- **Image input is not mapped.** A canonical image part carries only a reference and there is no resolver, so `imageInput` stays false and the "image input" conformance case is skipped, not passed. It needs an injected resolver, size caps and a media-type allowlist (a later PRD).
- **Structured output** is mapped with `strict: true`, verified live only on one flat schema. A nested schema is an open live check, and the model's JSON must be validated by the runtime.

## Tasks
- [x] Tool schema mapper and reversible name mapper, with tests. Verified by `tool-name-mapper.test.ts` (round trip, encoded dots, history-only names, collisions, length and allowlist, prototype keys) and the "tools" group of `request-mapper.test.ts` (the tool shape matches the `openai-tool-call` fixture), all in `packages/model-providers/src/adapters/ibm-gateway/`.
- [x] Tool-call parser (sync and streamed deltas). Verified by `tool-arguments.test.ts` (caps, depth, unsafe numbers, empty arguments), the "tool calls" group of `response-mapper.test.ts` (sync, including the argument budget and canary), the "tool calls", "malformed tool calls" and "release of complete calls" groups of `stream-mapper.test.ts`, and the "tool calls" group of `ibm-gateway-provider.stream.test.ts`.
- [x] Usage normalizer. Verified by `response-mapper.test.ts` ("maps openai-text with usage and the cost header", `parseCostUsd`, the token count bound) and the "usage" group of `stream-mapper.test.ts`. The normalizer itself dates from P1-04 and P1-05.
- [x] Conformance: tool round trip, multi-tool, usage, structured output, and streamed tool calls (case 14). Verified by `ibm-gateway.conformance.test.ts` (the suite, plus the exact skipped list, which is only "image input") and `packages/model-providers/src/testing/conformance.test.ts` (14 cases, negative tests, the reported skipped parallel half). Image input is **not declared** (`imageInput` is false), so that case is not applicable and is reported as skipped.

## Acceptance criteria
- [x] A fixture-driven tool round trip passes: request, tool call, result, final text. Verified by the "tool call and tool result continuation" and "multiple tool calls" cases in `ibm-gateway.conformance.test.ts`, by `ibm-gateway.http.test.ts` ("continues the round trip with the tool result on the next request"), and by the `openai-tool-call` and `openai-parallel-tools` fixtures in `response-mapper.test.ts` and `fixtures.test.ts`.
- [x] Malformed tool-call JSON from the model produces a typed error or a flagged invalid call, never a crash. Verified by `tool-arguments.test.ts` (invalid JSON, non-object, deep nesting, unsafe numbers, none echoed) and `ibm-gateway.http.test.ts` ("ends a stream with invalid tool arguments in a MalformedResponseError event"). The typed error is `MalformedResponseError`.
- [ ] Usage is present and consistent in both modes. **Partially met.** `generate` always has token counts and a cost when the gateway header is a plain decimal. Streams carry no usage in practice (no usage chunk is observed and `stream_options` is not sent). If a chunk arrived, the mapper would emit it before `done` (`stream-mapper.test.ts`). See the deviation above and the P1-07 follow-up.

## Verification
- [x] `pnpm test` (37 files passed, 929 tests passed, 9 skipped at the time of writing).
- [ ] Live opt-in test: ask the real model to call a trivial `echo` tool and confirm the continuation. **Not done: the live gateway was not called.** The check moves to P1-07 (smoke CLI and opt-in live tests), together with the streamed tool-call shape, tool history without declared tools, a nested structured-output schema, and `stream_options.include_usage`.

Spec refs: FR-004, §5.3, §5.8, §6.8.
