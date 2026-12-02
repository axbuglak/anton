# ADR-0007: IBM gateway contract

- Status: Accepted
- Date: 2026-12-01

## Context

P1-03 needs the verified facts about the IBM gateway before any adapter code (spec §5.5, §16.1). The user ran the probe from `docs/gateway-probe.md` against `https://api.servicesessentials.ibm.com/` with a real key and shared the reviewed result. Everything below was observed in that run (22 requests, 2026-12-01). Sanitized samples are committed in `packages/model-providers/src/adapters/ibm-gateway/fixtures/` and guarded by a test.

## What the gateway is

A LiteLLM proxy (response header `x-litellm-version: 1.105.0`) behind Cloudflare, in front of AWS Bedrock for Claude (`x-litellm-model-name: global.anthropic.claude-sonnet-5-5`). It serves other vendors' models too: `GET /v1/models` lists 28 models for this key, including Gemini, GPT, Llama, Granite and Mistral entries. The product name IBM uses is not stated by the gateway and is not needed by the adapter.

## Decision

**Build one adapter on the OpenAI Chat Completions protocol** (`POST /v1/chat/completions`). It is the only protocol that verified every capability, and it is the shape the gateway uses for all 28 models, so the same adapter can serve a second model later by changing `IBM_GATEWAY_MODEL`. The adapter lives in `adapters/ibm-gateway`. The Anthropic Messages path (`POST /v1/messages`) also works and stays unused for now.

### Verified facts

| Item                       | Result                                                                                                                                                                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base URL                   | `https://api.servicesessentials.ibm.com/`                                                                                                                                                                                                                                              |
| Auth                       | `Authorization: Bearer <key>` on both protocols. No other header is required (the Anthropic path took the bearer token plus `anthropic-version`). The key must start with `sk-`: otherwise the gateway answers "LiteLLM Virtual Key expected".                                         |
| Sonnet model ID            | `claude-sonnet-5-5`, listed by `GET /v1/models` with `max_input_tokens: 1000000` and `max_output_tokens: 128000`. The model list is the source of truth for context length. `IBM_GATEWAY_MODEL` must be set explicitly.                                                                |
| Text                       | `choices[0].message.content`, `finish_reason` `stop`.                                                                                                                                                                                                                                  |
| Streaming                  | Server-sent events of `chat.completion.chunk`, text in `choices[0].delta.content`, a last chunk with `finish_reason` and an empty delta, then `data: [DONE]`. **No usage chunk is sent** unless the gateway is asked for one (see open questions).                                     |
| Tool calling               | `tools: [{type: "function", function: {name, description, parameters}}]`. The reply has `finish_reason: "tool_calls"` and `message.tool_calls[]` with `id` (`tooluse_...`), `function.name` and `function.arguments` as a **JSON string**. `content` is `""`.                          |
| Tool result                | `{role: "tool", tool_call_id, content}` after an assistant message that repeats the `tool_calls`. Accepted, and the model answered from the result.                                                                                                                                    |
| Parallel tool calls        | Yes. Two calls in one turn, distinct IDs, `index` 0 and 1.                                                                                                                                                                                                                             |
| Structured output          | Yes with `response_format: {type: "json_schema", json_schema: {name, strict, schema}}`. The answer is JSON text in `message.content`. Verified on one simple schema only.                                                                                                              |
| Image input                | Yes. `{type: "image_url", image_url: {url: "data:image/png;base64,..."}}` inside a user message. A 16 px red PNG was identified as red. Only base64 data URLs were tested.                                                                                                             |
| Usage (non-streaming)      | `usage.prompt_tokens`, `completion_tokens`, `total_tokens`, plus `cache_read_input_tokens`, `cache_creation_input_tokens` and nested detail objects. Maps to `Usage.inputTokens` and `outputTokens`.                                                                                   |
| Cost                       | Response header `x-litellm-response-cost` (USD, a decimal string such as `7.999999999999999e-05`) on non-streaming replies. **Absent on streams and on errors.** `Usage.costUsd` can be filled for `generate` and stays absent for `stream`.                                           |
| Auth error                 | HTTP 401, body `{"error": {"message": "...", "type": "auth_error", "param": "None", "code": "401"}}`. The message echoes a masked form of the received key, so error bodies must never be copied into thrown messages or logs.                                                         |
| Unknown or forbidden model | HTTP 403, `error.type: "team_model_access_denied"`. Mapped to `AuthError`: the key lacks access, and a retry cannot succeed.                                                                                                                                                           |
| Gateway timeout            | `x-litellm-timeout: 600.0` (seconds) was seen on one error response. The client's own timeout (`IBM_GATEWAY_TIMEOUT_MS`) is the one that matters.                                                                                                                                      |
| Latency                    | Text 0.8 to 0.9 s, tool and structured calls 1.0 to 1.3 s, 0.3 to 0.4 s for a rejected request, measured from Europe (Frankfurt edge).                                                                                                                                                 |
| Anthropic-style findings   | Streaming (with usage), tools, parallel tools and image input also work. Forced `tool_choice` is rejected by Bedrock with HTTP 400 ("tool_choice: type tool and any are not supported for this model"), so the forced-tool trick for structured output is not available on this model. |

### Mappings the adapter will use

- **Finish reason:** `stop` to `stop`, `tool_calls` to `tool_calls`, `length` to `length`. Any other value is a `MalformedResponseError`, not a guess.
- **Tool call arguments:** parse the JSON string with Zod. A string that does not parse is a `MalformedResponseError`, because model output is untrusted input.
- **Tool names:** the probe used `get_current_time`. Internal IDs are dotted (`obsidian.search`). OpenAI-style function names allow letters, digits, underscores and hyphens, and Bedrock is stricter, so the adapter keeps a reversible mapping (for example `.` to `__`). This is **not yet verified** against the gateway and is the first thing P1-06 tests.
- **Assistant tool-call messages** are sent back with `content: ""` and the original `tool_calls`. The gateway added a non-standard `index` field to each call, which the adapter does not need to send.

### Errors to normalize

| Status                   | Canonical error                                | Source                                      |
| ------------------------ | ---------------------------------------------- | ------------------------------------------- |
| 401, 403                 | `AuthError`                                    | observed                                    |
| 400, 422                 | `InvalidRequestError`                          | observed (400 on a rejected tool choice)    |
| 429                      | `RateLimitError` with `retry-after` if present | **not observed**, standard behavior assumed |
| 5xx, connection reset    | `UnavailableError`                             | **not observed**                            |
| Client timeout           | `TimeoutError`                                 | by construction                             |
| Body that does not parse | `MalformedResponseError`                       | by construction                             |

## Open questions (unknown, with a plan)

| Unknown                                                | Plan                                                                                                                                                                                                             |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Usage in streams                                       | Try `stream_options: {"include_usage": true}` in P1-05 with a live call. If the gateway ignores it, stream usage stays absent and the runtime takes usage from `generate`, or an estimate marked as an estimate. |
| Rate-limit behavior, `retry-after` format, 5xx body    | Not triggered, to avoid burning the key's quota. Build from standard behavior, and add a fixture on the first real 429. The conformance suite covers the mapping with a mock.                                    |
| Rate limits and budget of the key                      | Ask the gateway owner. The probe output showed the key has a running spend, so the key has a budget. Treat a budget-exceeded error as non-retryable once its shape is seen.                                      |
| Tool-name restrictions (dots)                          | Verify in P1-06 with a live opt-in test (`ANTON_LIVE_TESTS=1`).                                                                                                                                                  |
| Structured output on complex schemas                   | Verified on one flat schema. Re-test in P1-06 with a nested schema before relying on it.                                                                                                                         |
| Image formats beyond base64 PNG, size limits           | Out of scope until image attachments exist. Re-test then.                                                                                                                                                        |
| Upstream behavior on cancellation (does billing stop?) | Unknown. The client aborts the connection, and nothing more is promised. Measure in P1-05.                                                                                                                       |
| Data retention and processing policy                   | Not documented by the gateway. Ask the gateway owner before sending anything personal. The privacy rules in spec §5.9 apply until then.                                                                          |
| Whether the other 27 models behave the same way        | Not tested. Not needed for the first release.                                                                                                                                                                    |

## Alternatives

- **Anthropic Messages adapter.** It verified streaming with usage, which the OpenAI path lacks. It cannot do structured output on this model, and it ties the adapter to one vendor's protocol, while the OpenAI shape also fronts the other 27 models. Revisit if stream usage cannot be had any other way.
- **Two adapters.** Doubles the mappers and tests for no verified gain until a requirement needs the second one.
- **A vendor SDK (`openai` or `@anthropic-ai/sdk`).** Adds a dependency, and the gateway deviates from both protocols in small ways (extra fields, LiteLLM error bodies). A plain `fetch` client with Zod-validated responses is smaller and stays in our control. The lint deny list also forbids these SDKs in the contracts.

## Consequences

- **P1-04** builds the OpenAI-style request and response mappers and the error mapper from the committed fixtures, and runs the conformance suite against a mock server that replays them.
- **P1-05** has to resolve stream usage, handle `data: [DONE]`, and treat a stream that ends without it as malformed.
- **P1-06** verifies tool names with dots, parallel calls and structured output on a harder schema with a live opt-in test.
- The model list is account-specific, so the committed `models.json` fixture keeps only the Sonnet entry.
- **P1-06 note ([ADR-0010](0010-ibm-gateway-tool-calling-and-structured-output.md)).** The open item "tool-name restrictions (dots)" is moot: the adapter always encodes `.` as `__` through a per-request table, so it no longer depends on the gateway accepting dots. The open item "structured output on complex schemas" is **still open**: `strict: true` is mapped, and a nested schema has not been checked live (assigned to P1-07). Streamed tool-call chunks were never captured live, so ADR-0010's streamed fixtures are synthetic.
- The probe wrote the key's account spend to local disk, because its header filter did not match `x-litellm-key-spend`. That is fixed (any header with `spend` in its name is dropped) and tested. The probe output stays in the gitignored `storage/`, and no committed file contains it.
- `Usage.costUsd` comes only from the gateway's response header, never from a local price table, so cost is absent for streams.
