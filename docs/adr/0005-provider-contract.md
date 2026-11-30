# ADR-0005: Provider contract and workspace package resolution

- Status: Accepted
- Date: 2026-11-30

## Context

P1-01 defines the language the application uses to talk to any model (spec §5.2 to §5.4). It also creates `packages/domain` and `packages/model-providers`, which makes it the first PRD where one workspace package imports another. Until now each package was self-contained.

## Decision

### Contract

- **Placement:** `domain` holds the pure message types (`Message`, `ContentPart`, `ToolCall`, `Usage`, `JsonObject`) and small constructors. It imports nothing and contains no Zod. `model-providers/src/contracts` holds `ModelProvider`, `ModelRequest`, `ModelResponse`, `ModelCapabilities`, the stream events, the errors and the Zod request schema.
- **Strategy seam:** `ModelProvider` is a plain interface. A function or class per adapter is the lightest form that works.
- **Errors:** an abstract `ProviderError` with a `kind` and a `retryable` flag, and one subclass per kind: auth and invalid-request and malformed-response and cancelled are not retryable, rate-limit and timeout and unavailable are. `RateLimitError` carries an optional `retryAfterMs`. Messages must not contain secrets or prompt text.
- **Failure delivery:** `generate` throws a `ProviderError`. A `stream` never throws after it starts and ends with a terminal `error` event, so a consumer cannot mistake a failure for a normal end. The skill text says a malformed stream "raises a typed error"; this is the same error type delivered as an event, which is what the PRD's event union specifies.
- **Capabilities:** every flag is an explicit boolean, and `contextLength` is `number | null`. `assertRequestSupported` runs before anything is sent and throws `UnsupportedCapabilityError` for streaming, tools, structured output or image input the provider lacks. Nothing is dropped or faked.
- **Validation:** only `ModelRequest` has a Zod schema, because it is the one shape that crosses a boundary now. Responses and events get schemas in the adapters that parse vendor data.
- **Lint:** `no-restricted-imports` forbids known vendor SDK packages in `domain`, `agent-runtime` and `model-providers/src/contracts`. It was checked with deliberate violations. The list is a deny list, so a new vendor package needs a new entry.

### Workspace resolution

- Each package's `exports` and `types` point at `src/index.ts`, not at `dist`. Project references rewrite that to the emitted declarations, so `tsc -b` works from a clean checkout without a prior build. A `dist` path failed because the typecheck emits into `dist/.typecheck`.
- Vitest aliases `@anton/<name>` to `packages/<name>/src/index.ts`, so tests run from source.
- `main` and the `default` export still point at `dist/index.js`, which is what the built server will load.

## Alternatives

- **Zod schemas in `domain`:** would make `domain` depend on Zod and break "imports nothing".
- **Throw from `stream` after it starts:** a consumer loop would need a try/catch around iteration and could forget it. A terminal event is explicit.
- **Capabilities as a list of strings:** easier to extend and easier to typo. Typed booleans fail at compile time.
- **Build before typecheck:** slower and a second source of truth for types.

## Consequences

- Adapters (P1-04 onward) must map every vendor failure to a `ProviderError` subclass and every stream failure to an `error` event. The shared conformance suite (P1-02) has to test both.
- The first real adapter may need fields the contract lacks, such as cache usage or stop sequences. Add them then, with an ADR if the shape changes.
- `exports.types` pointing at source means a consumer outside this workspace could not use the packages. That is fine while every package is private.
- The vendor deny list can go stale. Review it when a package is added to an adapter.
