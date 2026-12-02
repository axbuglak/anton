---
type: Decision
title: "IBM gateway adapter: tool calling and structured output (P1-06)"
description: "Tool names always encode dots through a per-request table, tool arguments are parsed with caps and bad JSON is a typed error, streamed complete calls are released at [DONE], and stream usage stays absent."
tags: [gateway, adapter, p1-06, tools, structured-output, usage, security, conformance]
generated: { by: agent/mcp, at: "2026-12-02T01:21:40Z" }
status: stable
---

Decided 2026-12-02 in `docs/adr/0010-ibm-gateway-tool-calling-and-structured-output.md`. Built and tested against a mock gateway only. The real gateway has NOT been called. The streamed tool-call fixtures are SYNTHETIC (only synchronous tool-call samples were captured live in P1-03). The first live check is the P1-07 smoke CLI.

## Structure
`createToolNameTable(request)` builds a per-request `ToolNameTable` used by the request mapper, the sync response mapper and the stream mapper. `tool-arguments.ts` (`parseToolArguments`, `buildToolCall`, limits), `tool-call-accumulator.ts` (fragments by wire index) and `finish-reason.ts` (`stop`, `length`, `tool_calls` through a Map) are the new parts.

## Decisions
- Tool names: `.` is always encoded as `__` (no dependence on the gateway accepting dots, so the ADR-0007 open item is moot). Wire name allowlist `[A-Za-z0-9._-]`, 64 characters after encoding. Offered tools map both ways, collisions among them are InvalidRequestError. Names that appear only in history map one way. Unknown but valid-looking returned names are surfaced as-is for the runtime to reject. Returned names failing the allowlist or length are MalformedResponseError (the history-poison scenario).
- Arguments: JSON text, caps of 1 MiB per call, 4 MiB per turn, 32 calls, depth 32 (iterative walk). Non-finite numbers and unsafe integers are rejected so the executed value equals the hashed and persisted one (approval binding). Empty text is `{}`. Invalid JSON is a typed MalformedResponseError, not a flagged call, because the canonical ToolCall has no invalid flag (a flagged call is a possible P3 contract change).
- Streams: accumulate by wire index. Deltas are unvalidated display data. Validated `tool-call-complete` events are BUFFERED and released only at `[DONE]`, before usage and done. A second finish chunk or content after the finish reason is MalformedResponseError.
- Continuation: role tool with tool_call_id, never merged into system or user text. `TOOL_ERROR_PREFIX` "Error: " marks failed results (no wire field). Request validation: unmatched result, duplicate result, reused call id, duplicate tool definitions. Never sent: tool_choice, parallel_tool_calls, stream_options.
- Capabilities: toolCalling, parallelToolCalls, structuredOutput true. imageInput stays false (an ImageReferencePart carries only a reference, there is no byte resolver, and it needs an injected ImageResolver, size caps and a media-type allowlist in a later PRD).
- Structured output: `strict: true`, verified live only on one flat additionalProperties:false schema. A nested schema is an open live check. The model's JSON is untrusted and the runtime must validate it.
- Usage: present on generate (cost only from the x-litellm-response-cost header). Streams carry no usage chunk and include_usage is not sent, so the PRD line "usage in both modes" is met as "on generate, and on streams only if the gateway emits it" (deliberate deviation). Follow-up: live probe in P1-07, then send it and flip streamUsage to required.
- Retry: unchanged from ADR-0008. The application executes tools, never the gateway.

## Open items (P1-07, needs the user's key)
Live echo-tool round trip, streamed tool-call chunk shape, tool history with no declared tools (Bedrock or Anthropic may reject it), strict with a nested schema, include_usage on streams, image input. A flagged invalid tool call in the contract is a possible P3 change.

## Obligations for P3 and P5
See `architecture/tool-execution-pipeline` (section "Adapter obligations").

# Related Concepts
- [IBM gateway adapter: streaming and cancellation (P1-05)](gateway-adapter-streaming.md): Builds on the P1-05 stream reader: adds streamed tool-call accumulation and release at [DONE]
- [Provider-agnostic model layer](provider-agnostic-models.md): Extends the conformance suite to 14 cases and turns on tool and structured output capabilities
- [IBM gateway (first model route)](../facts/ibm-gateway.md): Maps the observed tool and structured output formats, mock-verified only, streamed calls synthetic
- [Tool execution pipeline](../architecture/tool-execution-pipeline.md): Leaves the listed obligations to the runtime, policy and approval layers
- [Approval integrity](../requirements/approval-integrity.md): Rejects unrepresentable numbers so the executed arguments equal the hashed ones
- [PRD roadmap and open items](../plan/prd-roadmap.md): P1-06 is done, live checks move to P1-07
