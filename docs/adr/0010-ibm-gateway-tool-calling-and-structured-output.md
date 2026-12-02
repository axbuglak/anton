# ADR-0010: IBM gateway adapter, tool calling and structured output

- Status: Accepted
- Date: 2026-12-02

## Context

P1-06 maps tool definitions, tool calls, tool results, structured output and usage through the IBM gateway adapter. The protocol facts are fixed by [ADR-0007](0007-ibm-gateway-contract.md): `tools` in the OpenAI function format, `finish_reason: "tool_calls"`, `message.tool_calls[]` with `function.arguments` as a JSON string, `{role: "tool", tool_call_id, content}` for results, parallel calls with distinct IDs, and `response_format` with `json_schema` (verified on one flat schema). [ADR-0008](0008-ibm-gateway-adapter-text-and-errors.md) and [ADR-0009](0009-ibm-gateway-streaming-and-cancellation.md) left the capability flags false and `tool_calls` finish reasons as errors, and ADR-0007 left two items open for this PRD: whether tool names with dots are accepted, and structured output on a nested schema.

The gateway was **not called** while building P1-06. Everything is tested against the local mock gateway that replays the P1-03 fixtures and scripted replies. Only synchronous tool-call samples were ever captured live. **The streamed tool-call fixtures and mock replies are synthetic**: they follow the OpenAI chat-completions convention and have never been seen from the real gateway. The first real call is the P1-07 smoke CLI.

Model output is untrusted. A tool call is a proposal. The application, not the adapter, decides whether it runs (CLAUDE.md, "the model proposes, the application decides"). The adapter's job is to deliver proposals in a canonical, bounded and faithfully representable form, and to refuse anything it cannot represent faithfully.

## Decision

### Structure

The adapter stays an Adapter of pure mappers around the injected `HttpClient`. P1-06 adds four small parts and extends the three mappers:

- **`tool-name-mapper.ts`:** `createToolNameTable(request)` builds a `ToolNameTable` once per request. The request mapper, the sync response mapper and the stream mapper all receive the same table, so names sent and names decoded come from one mapping.
- **`tool-arguments.ts`:** `parseToolArguments` (JSON text to a bounded `JsonObject`) and `buildToolCall` (id, name and arguments checks shared by the sync and the stream path), plus the limits.
- **`tool-call-accumulator.ts`:** folds streamed `delta.tool_calls` fragments by wire `index`, and validates them in one step at completion.
- **`finish-reason.ts`:** `mapFinishReason` for `stop`, `length` and `tool_calls`, through a `Map`.

```mermaid
flowchart TD
  Req["ModelRequest (internal tool IDs)"] --> Guard["assertRequestSupported"]
  Guard --> Table["createToolNameTable: per-request ToolNameTable"]
  Table --> ReqMap["request-mapper: tools, tool_calls, role tool"]
  ReqMap --> Gateway[("IBM gateway")]
  Gateway --> Mode{"generate or stream?"}
  Mode -- generate --> RespMap["response-mapper: Zod, finish reason, buildToolCall per call"]
  Mode -- stream --> Acc["tool-call-accumulator: fragments by wire index"]
  Acc --> Deltas["tool-call-delta events (unvalidated display data)"]
  Acc --> Finish["finish chunk: validate all calls, buffer tool-call-complete events"]
  Finish --> Done["[DONE]: release complete events, then usage, then done"]
  Table -. "fromWire / isOfferedWireName" .-> RespMap
  Table -. "fromWire / isOfferedWireName" .-> Acc
  RespMap --> Out["ModelResponse (internal tool IDs)"]
  Done --> Out2["ModelStreamEvent sequence"]
```

### (a) Tool names

- The dot is **always** encoded as `__` (`obsidian.search` travels as `obsidian__search`), whether or not the gateway accepts dots. ADR-0007's open item ("verify tool names with dots live") is therefore moot: behavior no longer depends on an unverified gateway detail. A live round trip with a dotted wire name is not needed for correctness and is not planned.
- The mapping is a **per-request table**, not a global string replace. Decoding looks the wire name up in the table of tools offered in this request, so a name that merely looks encoded is never decoded by guessing (`a__b` is not turned into `a.b` unless `a.b` was offered).
- The wire name must match `[A-Za-z0-9._-]` and be at most 64 characters **after** encoding (`MAX_TOOL_NAME_LENGTH`). A name that fails is an `InvalidRequestError` with a fixed message that never echoes the name.
- **Offered tools map both ways.** Two offered tools whose wire names collide (`a.b` and `a__b`), or the same tool offered twice, are an `InvalidRequestError`.
- **Names that only appear in assistant history map one way** (to the wire). A name the model once emitted can then never make a later request unsendable by clashing with, or decoding into, a tool offered now. A history-only name whose wire form equals an offered tool's wire name is allowed: it is sent as that wire name, and the gateway just sees the same name again.
- **Names returned by the model:** an offered wire name decodes to its internal ID. A name that is not offered but is valid-looking (allowlist and length) is surfaced **as-is** for the runtime to reject, as the PRD design says. A name that fails the allowlist or the 64-character limit is a `MalformedResponseError`, and so is any name over `MAX_TOOL_NAME_WIRE_CHARS` (256) or an empty one. Reason: the runtime stores the call in the history, and a name the adapter refuses to encode would make every later request of that conversation fail (the history-poison scenario).
- Tool calls in a reply to a request that offered no tools are a `MalformedResponseError`.

### (b) Arguments

- `function.arguments` is JSON text. `parseToolArguments` parses it with caps: **1 MiB per call** (`MAX_TOOL_ARGUMENT_CHARS`), **4 MiB for all calls of one turn** (`MAX_TOTAL_TOOL_ARGUMENT_CHARS`), **32 calls per turn** (`MAX_TOOL_CALLS_PER_TURN`), nesting depth **32** (`MAX_TOOL_ARGUMENT_DEPTH`), id length 256 (`MAX_TOOL_ID_CHARS`).
- The depth is checked by an **iterative** walk, not recursion, because the depth is not yet bounded while the walk runs and a recursive walk would overflow the stack on a payload a few thousand levels deep.
- **Non-finite numbers and integers beyond the safe range are rejected.** `JSON.parse` silently changes such numbers (`9007199254740993` becomes `...992`, `1e999` becomes `Infinity`, which serializes as `null`). Approvals are bound to the canonical hash of the arguments, so the value that is executed must equal the value that was hashed and persisted. Rejecting is the only way to guarantee that.
- Empty or whitespace-only text becomes `{}` (argument-less tools may arrive that way). Anything else that is not a JSON object is an error. `__proto__` stays an own data property and `Object.prototype` is untouched.
- **An invalid argument string is a typed `MalformedResponseError`, not a flagged invalid call.** The canonical `ToolCall` has no "invalid" flag. A flagged call would be a contract change and would put a half-parsed model proposal into the runtime's hands. The PRD allows either ("a typed error or a flagged invalid call"). Open item: a flagged invalid call, so the model can see and correct its own mistake instead of the whole turn failing, is a possible P3 contract change.
- Every message is fixed text and never quotes the arguments, which may hold secrets or note content.
- The finish reason must agree with the calls: `tool_calls` with no calls, and calls with `stop` or `length`, are `MalformedResponseError` (`length` with calls means the arguments may be cut off).
- Call ids within one response must be unique. Uniqueness across a conversation is **not** checked by the adapter (see the obligations).

### (c) Streamed tool calls

- `createToolCallAccumulator` keys fragments by the wire `index`, which is how parallel calls are told apart. It tolerates the usual variations of the OpenAI convention: the id repeated on every fragment, an empty or null `arguments` on the first fragment, null fields, and several calls in one chunk. A fragment that changes the id or name of an index, a new index that reuses an id, a first fragment without an id or a name, and more than 32 calls are `MalformedResponseError`.
- Each non-empty argument piece produces a `tool-call-delta` event. **Deltas are unvalidated display data**: partial JSON and a name that may not be offered. They must never feed execution.
- At the finish chunk the accumulator validates every call (`buildToolCall`, same code as the sync path) and the stream mapper **buffers** the resulting `tool-call-complete` events. They are **released only at `[DONE]`**, in index order, before `usage` and `done`. A stream that fails before its end therefore never exposed a complete call that a consumer could already have acted on. The cost is that a complete call is not delivered until the stream ends, which is a small delay for a gateway that sends `[DONE]` right after the finish chunk.
- A second finish chunk, or any content (text or tool-call fragments) after the finish reason, is a `MalformedResponseError`. Tool calls with a finish reason other than `tool_calls`, and `tool_calls` with no calls, are `MalformedResponseError` as well.
- The streamed fixtures are synthetic (see Context). If the real gateway streams tool calls in another shape, the failure mode is a `MalformedResponseError`, not a wrong call.

### (d) Continuation messages and request-side validation

- A canonical tool result is sent as `{role: "tool", tool_call_id, content}` (ADR-0007). Results are **never merged into system or user text**, so a tool result can not pose as an instruction from a higher-trust role. An assistant message with calls keeps its text as `content` and repeats the calls as `tool_calls`, with `arguments` serialized by `JSON.stringify`. An unserializable history value (a cycle, a BigInt, too deep) is an `InvalidRequestError`, and the original error is dropped because it can quote argument content.
- The wire has no error flag on a tool message, so a result with `isError: true` is sent with the prefix **`TOOL_ERROR_PREFIX` = `"Error: "`** in the text. This alters the tool-result text. It is acceptable because the runtime frames every tool result as untrusted data anyway and the model needs to know a call failed.
- Request-side validation, all `InvalidRequestError` with fixed messages: a tool result that does not answer an earlier tool call, a second result for the same call, a call id used by more than one call in the history, duplicate tool definitions, and name collisions (see (a)).
- **Never sent:** `tool_choice` (forced choice is rejected by Bedrock for this model, ADR-0007, and the default is the verified behavior), `parallel_tool_calls` (the default is the verified behavior) and `stream_options` (see (f)).
- Structured output: `response_format: {type: "json_schema", json_schema: {name: "anton_response", strict: true, schema}}`. The name is fixed (`RESPONSE_FORMAT_NAME`) because the canonical request has none. The schema is passed through unchanged.

### (e) Capabilities after P1-06

- `toolCalling`, `parallelToolCalls` and `structuredOutput` are **true**. `streaming` and `cancellation` stay true. `audioInput` and `audioOutput` stay false.
- `imageInput` stays **false**, although the gateway accepts images (ADR-0007). A canonical `ImageReferencePart` carries only a reference, and no byte resolver or attachment store exists. Sending images needs an injected `ImageResolver`, size caps and a media-type allowlist, and that belongs to a later PRD (attachments). A request with an image part is refused with `UnsupportedCapabilityError` before anything is sent, and the request mapper throws as a safety net so an image is never dropped silently. Conformance case "image input" is therefore skipped, not passed.
- **Structured output caveat.** `strict: true` is verified only on one flat `additionalProperties: false` schema (ADR-0007). A nested schema has **not** been checked live and stays an open live check. Whatever the model returns is untrusted JSON text: the runtime must parse and validate it against its own schema and must not assume the gateway enforced it.

### (f) Usage

- On `generate`, `Usage.inputTokens` and `outputTokens` come from `usage.prompt_tokens` and `completion_tokens` (bounded at 100,000,000), and `costUsd` comes **only** from the `x-litellm-response-cost` header, accepted only as a non-negative decimal (ADR-0008). Cost is never estimated locally.
- **Streams carry no usage chunk** (ADR-0007) and the adapter still does not send `stream_options.include_usage`, because no live probe has shown that the gateway accepts it and an unsupported parameter could turn every stream into a 400. If a usage chunk ever arrives, the stream mapper holds it until `[DONE]` and yields `usage` before `done`, without cost.
- **Deliberate deviation from the PRD line** "usage is present and consistent in both modes": it is met as "present on `generate`, and on streams only if the gateway emits it". The acceptance criterion stays unticked in the PRD. **Follow-up:** probe `include_usage` live in P1-07. If the gateway accepts it, send it and switch the adapter's `streamUsage` conformance opt-in from `"optional"` back to `"required"`.

### (g) Retry

A tool-call request is still a pure completion: the **application** executes tools, never the gateway, so a retried request cannot run a tool twice. The retry reasoning of [ADR-0008](0008-ibm-gateway-adapter-text-and-errors.md) is unchanged (retry only rate-limit and unavailable errors, never a timeout, and for streams only before the headers per [ADR-0009](0009-ibm-gateway-streaming-and-cancellation.md)).

## Alternatives

- **Depend on the gateway accepting dots in tool names.** Rejected: unverified, and a failure would show up only live, as a 400 on every tool request. Always encoding costs nothing and removes the dependency.
- **A global `replaceAll("__", ".")` decode.** Rejected: a tool named `my__tool` would decode wrongly, and a model could name a call so that it decodes into an offered tool. The per-request table decodes only what the request offered.
- **Treat history-only names as bidirectional.** Rejected: a name the model once emitted could collide with a tool offered later and make the conversation unsendable.
- **Surface every unknown name as-is, including names outside the allowlist.** Rejected: the runtime would persist a name the adapter can not send back, and that conversation would then fail on every later request.
- **A flagged invalid call for bad argument JSON.** Deferred: it needs a field on the canonical `ToolCall`, which is a contract change owned by P3. A typed error is the safe default until then.
- **Emit `tool-call-complete` as soon as a call's arguments close.** Rejected: a later chunk can still be malformed, and a consumer may already have acted. Buffering until `[DONE]` costs a short delay.
- **Rely on `JSON.parse` for numbers.** Rejected: it changes numbers the approval hash and the executed value must agree on.
- **Send `tool_choice` or `parallel_tool_calls` explicitly.** Rejected: the gateway's defaults are the verified behavior and forced choice is rejected for this model.
- **Declare `imageInput` true with data-URL support.** Rejected: no component can turn a reference into bytes yet, and the size and media-type rules are undecided.
- **Send `stream_options.include_usage` now.** Rejected until a live probe (see (f)).

## Consequences

- The conformance suite has **14 cases** (see ADR-0006 Amendments): case 14 "streamed tool calls". The IBM adapter skips only "image input".
- The runtime sees internal tool IDs only. The mapping is private to the adapter.
- Mock-verified only: every tool-call behavior, including sync. The live-verified facts remain those of ADR-0007 (sync tool call with distinct ids, tool result continuation, parallel calls, one flat structured schema).
- Nothing in the adapter authorizes anything. The obligations below are what the layers above must still do.

### Obligations for the P3 runtime and the P5 policy and approval layers

- Resolve each call's name against the set offered **in this turn** by exact match. An unknown name becomes an error result for the model and does not echo the model's string.
- Act only after `done` with finish reason `tool_calls`, from the validated `tool-call-complete` events. Never from `tool-call-delta`.
- Call ids are unique per response in the adapter, but **per conversation** only the runtime can check it. Reject a reused id.
- Validate arguments with strict per-tool Zod schemas, with no passthrough, and never `Object.assign` or merge onto arguments.
- Hash canonically with an iterative walk over the **validated** object, so the approved value is the executed value.
- Reject NUL, control characters and lone surrogates in path-like and identifier arguments. The adapter checks JSON validity and number representability only.
- Frame tool results and any displayed deltas as untrusted data.
- Do not persist or replay model-provided names or ids that failed the offered-set check.
- Validate structured-output JSON against the schema you asked for.
- Approvals and policy never come from model output.
- Do not retry after the first `text-delta` of a stream (from ADR-0009).

### Open items and live checks (assigned to P1-07, need the user's key)

- A live round trip with an `echo` tool (the PRD verification line).
- The shape of **streamed** tool-call chunks. The streamed fixtures are synthetic.
- Tool history sent with **no declared tools** (the adapter sends it as is; Bedrock or Anthropic may reject it).
- `strict: true` with a **nested** schema.
- `stream_options.include_usage` on streams.
- Image input (and the resolver, caps and allowlist it needs).
- A flagged invalid tool call in the canonical contract (P3).
- Still open from earlier ADRs: total deadline across retries, retry of a possibly billed POST, unobserved 429 and 5xx shapes, system-role and `max_tokens` fixtures, whether aborting a stream stops billing.

## Amendments

- **P1-07 ([ADR-0011](0011-provider-smoke-cli-and-live-tests.md)), the live checks above have tooling, and are still not run.** The echo tool round trip, the streamed tool-call chunk shape, tool history with no declared tools, `strict: true` with a nested schema and `stream_options.include_usage` are covered by the opt-in live suite (`ANTON_LIVE_TESTS=1 pnpm test:live`) and by the probe extras (`--extras-only`), which keep the raw wire samples the adapter would hide. A malformed streamed tool call in the live suite is reported as "synthetic streamed fixture may be wrong". The follow-up for `include_usage` (send it and set `streamUsage` back to `"required"` if accepted) is unchanged and waits for the results. Commands, the budget, the review checklist and an empty results table are in [docs/live-checks.md](../live-checks.md). The real gateway has not been called, so the streamed fixtures are still synthetic.
