# ADR-0025: Deterministic tool discovery

- Status: Accepted
- Date: 2026-12-04

## Context

Until P3-06 the loop offered every enabled, permitted tool in every request (`catalog.listForModel`, [ADR-0023](0023-bounded-agent-loop.md)). Each tool schema costs tokens and widens the model's choice, so a registry with dozens of tools (Obsidian, web, MCP) would degrade requests. Spec section 6.6 asks for a small essential set, a registry search, metadata-based retrieval and a configurable cap, with no second LLM router until measurement shows one is needed.

Facts and constraints:

- The registry already has `search` and `tokenize` ([ADR-0021](0021-tool-definition-and-registry.md)). `ToolContext` has five fixed fields (same ADR), so per-run discovery state cannot be added there.
- `agent-runtime` sees only interfaces and has no zod. Selection is pure logic and belongs there.
- The production registry is empty until P3-07. A request with no tools must still carry no `tools` key (the single-shot flow of P2).
- Tool descriptions and search results are data from the registry, not instructions. MCP tools (later) must not be able to claim essential status.
- Nothing here was observed with a real model or with more than a few real tools. The real gateway was never called.

## Decision

### Structure

```mermaid
flowchart TD
  prep["prepareRun in send-message.ts"] --> sel["ToolSelector.select"]
  loop["runAgent every round"] --> sel
  sel --> pure["selectTools: pure, deterministic"]
  pure --> cat["ToolCatalog list, search, listForModel"]
  sel --> store["DiscoveryStore keyed by runId"]
  st["search_tools tool"] --> store
  st --> cat
  loop --> end["finally: selector.endRun"]
  end --> store
```

- `packages/agent-runtime/src/discovery/` holds the pure `selectTools`, the `ToolSelector` interface (Strategy: a better selector can replace the keyword one without touching the loop), `createToolSelector`, the `DiscoveryStore`, the shared eligibility filter, query-term expansion and the `search_tools` tool.
- `loop/catalog-selector.ts` is the adapter used when no selector is configured: every enabled, permitted tool, as before P3-06.
- `apps/server/src/application/tool-discovery.ts` is the only wiring: it builds one selector over one store and registers `search_tools`.
- No `ToolMetadata` change. Reuses the registry `search` and `tokenize`.

### Selection rules

Eligible means enabled, every required permission granted, and healthy (an optional `isHealthy` hook on the config, for P7-06; absent means healthy).

- All-fit shortcut: when the eligible tools other than `search_tools` fit under the cap, all of them are offered and `search_tools` is hidden, because there is nothing to search for.
- Otherwise the cap is filled in this precedence: essential tools, then `search_tools`, then tools discovered in this run (most recent first, at most 8 remembered per run), then keyword matches of the user text (registry score order, id tiebreak).
- The final list is sorted by id in plain code-unit order (not `localeCompare`), so the same input gives the same list on every machine.
- The list never exceeds the cap (`ANTON_TOOLS_MAX_OFFERED`, default 12, range 1 to 64).
- Essential tools come from a config list at the composition root (empty now). It is deliberately not a metadata flag, so a tool from an MCP server cannot declare itself essential. Start-up throws a fixed-message error when the essential tools plus `search_tools` exceed the cap.

### Query terms

`expandQueryTerms` tokenizes like tool metadata, drops English and German stopwords, and adds variants: German transliteration (ae, oe, ue to a, o, u, matching the folded umlauts) and suffix trimming (en, er, n, e, s) for words of 6 or more letters, keeping at least 4 letters. At most 32 terms. Russian and Ukrainian are matched through tool keywords only, with no stemming. No stemming library.

### `search_tools`

A native tool, risk low, no permissions, input `{ query: string 1..200 }` (strict), output `{ tools: [{ id, description }] }` with at most `min(5, maxOffered - essentials - 1)` results (only as many as can still fit under the cap, so it never promises a tool that cannot be offered) and descriptions cut at 200 code points. It is hand-built from `validateToolMetadata` with a strict hand parser, because `agent-runtime` has no zod. It returns only eligible tools and skips essential tools and itself, then records the ids in the `DiscoveryStore` for the run. Newly found tools are offered from the next round.

The store is a runId-keyed in-memory map shared by the tool and the selector. It is not in `ToolContext` (fixed at five fields) and not in `LoopState`. At most 256 runs are tracked (oldest evicted). `runAgent` ends the run's entry in a `finally`, so a throw cannot leak it.

### Wiring

Query terms: each word is followed by its own variants, in first-seen order; over `MAX_QUERY_TERMS` (32) the first 16 and the last 16 terms are kept, so a long message still reaches its first and last words. `search_tools` is registered by the composition only when another tool is already registered (register all other tools first; a duplicate `search_tools` makes composition throw), so the production registry (empty) still sends no `tools` key. `prepareRun` and the loop both call the same selector, so the tool definitions priced in the context budget match what round 1 sends (parity pinned by a test). The selector is queried twice on round 1 for that reason. The debug log lists offered tool ids only.

## Alternatives

- An LLM router: an extra model call per request, cost and nondeterminism. Rejected by spec section 6.6 until measured.
- Embedding search: new dependency and index, no measured need. Out of scope.
- A metadata flag `essential`: an MCP tool could claim it. A server-side config list cannot be claimed by a tool.
- Discovery state in `ToolContext` or `LoopState`: breaks the fixed five-field context, or leaks selector state into the loop's state. A store keyed by run avoids both.
- Always send every tool: simplest, fails the token and choice cost once the registry grows.
- A stemming library: a dependency for a heuristic that tool keywords can cover.

## Consequences

- Request size is bounded by the cap, and selection is testable without I/O.
- The cap default 12 is a user-tunable guess. The real token cost of the schemas is unmeasured.
- Each `search_tools` call counts against the round and execution limits of ADR-0023.
- No new dependency, no schema or migration change, no change to the tool pipeline.

### Known residual risks

- Suffix trimming is a heuristic and can miss or over-match.
- `search_tools` captures the server-wide `grantedPermissions` at registration. It must become per-run when per-run permissions arrive (P5).
- The store is process-global, bounded by the 256-run cap.
- Live behaviour with a real model and more than 12 tools is unobserved. It needs real tools from P4.

### Known unverified

Whether the real model calls `search_tools` when the tool it needs is hidden, and whether the cap value is right against real schema sizes. See the P3-06 table in [live-checks.md](../live-checks.md).

### Inherited by later PRDs

- P3-07: register the first native tools. Until the count exceeds the cap everything is offered and `search_tools` stays hidden.
- P4-05: give Obsidian tools keywords (German, English, Russian, Ukrainian) so "search my notes" finds them. Decide which tools are essential in the composition root.
- P7-06: supply `isHealthy` from integration health.
- P5: make the permissions that `search_tools` and the selector see per run.

Related: [ADR-0021](0021-tool-definition-and-registry.md), [ADR-0023](0023-bounded-agent-loop.md), [ADR-0024](0024-context-builder.md).
