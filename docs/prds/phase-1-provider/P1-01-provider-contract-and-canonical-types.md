# P1-01 — Provider contract and canonical types

**Phase:** 1 · **Depends on:** P0-01 · **Size:** M

## Goal
Define the provider-neutral language the whole app uses to talk to any model. No vendor types leak past this boundary.

## Scope
Packages `packages/domain` (canonical types) and `packages/model-providers/contracts`.
- Messages: system, user, assistant, tool call, tool result. Content parts: text, image reference.
- `ModelRequest` (messages, tools, optional structured-output schema, limits) and `ModelResponse`.
- `ModelStreamEvent` union: text delta, tool-call delta/complete, usage, done, error.
- `ModelCapabilities` (streaming, tool calling, parallel tools, structured output, image input, audio, context length, cancellation).
- `Usage` (input/output tokens, optional cost).
- `ProviderError` hierarchy: auth, rate-limit, timeout, invalid-request, unavailable, malformed-response, cancelled. Each has a `retryable` flag.
- `ModelProvider` interface (spec §5.2): `id`, `getCapabilities`, `generate`, `stream`, optional `cancel`.

## Out of scope
Any adapter. Provider selection or routing (spec §5.7 says one provider first).

## Design
- Pure types and small helpers (Zod schemas where data crosses a boundary). No I/O.
- The interface is the **Strategy** seam: the runtime depends on `ModelProvider`, adapters implement it.
- Cancellation uses `AbortSignal` in `GenerateOptions` as the primary mechanism.

## Tasks
- [x] Write the types and Zod schemas.
- [x] Add helper constructors (e.g. `textMessage`) and a capability-check helper that throws a typed `UnsupportedCapabilityError`.
- [x] Unit tests for schemas and the error `retryable` mapping.
- [x] Lint rule: forbid importing vendor SDKs in `domain`, `agent-runtime` and `contracts`.

## Acceptance criteria
- Contract compiles and is documented in `docs/05_MODEL_PROVIDER_LAYER.md`.
- No vendor SDK appears in `domain` or `contracts` dependencies.
- Capability helper refuses unsupported features loudly (never silently).

## Verification
Typecheck, unit tests, and read through the exported surface for vendor-specific names.

Spec refs: FR-002, §5.2–§5.4, §16.3.
