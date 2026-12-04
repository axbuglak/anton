# P3-06 — Deterministic tool discovery

**Phase:** 3 · **Depends on:** P3-02, P3-05 · **Size:** S

## Goal
Send the model only a small, relevant set of tool schemas per request, without an extra LLM router.

## Scope
- `selectTools(userText, catalog, limits)`: always-on essential tools, plus keyword and category matches against tool names, descriptions and tags, capped at a configurable maximum.
- Filters: enabled only, permission-eligible only, integration healthy only (hook for P7-06).
- A `search_tools` essential tool lets the model ask for more tools by keyword. Newly found tools become available on the next round.
- Deterministic ordering with a stable tiebreak.

## Out of scope
Embedding-based tool search. An LLM router (spec §6.6 says measure first).

## Design
- A small pure scoring function (token overlap with weights) behind a `ToolSelector` interface (**Strategy**), so a better selector can replace it later without touching the loop.

## Tasks
- [x] Implement the selector and the `search_tools` tool. (`packages/agent-runtime/src/discovery/`, wired in `apps/server/src/application/tool-discovery.ts`)
- [x] Tests: cap enforced, disabled tools never returned, determinism, multilingual keywords (German, English) work with simple normalization. (unit tests of `selectTools`, the store, query terms and `search_tools`; loop tests with a scripted fake model; a server integration test on the real registry)
- [x] Log which tools were offered (IDs only) per run. (a debug line per round in the loop)

## Acceptance criteria
- [x] Tool count per request never exceeds the cap. (tested, including essential, discovered and matched tools together)
- [ ] A query such as "search my notes" surfaces the `obsidian.*` tools once they exist. (not verifiable yet: no such tools exist. Tested with stand-in tools whose keywords are German and English. Live check deferred until real tools exist, see the P3-06 table in [live-checks.md](../../live-checks.md).)
- [x] The same input always yields the same list. (tested, final list sorted by id in code-unit order)

## Verification
Unit tests, plus an inspection of the offered tool list in the debug logs. The manual part is the P3-06 table in [live-checks.md](../../live-checks.md).

Spec refs: §6.6, §8.6.

## Completion notes

Done on 2026-12-04 for everything that does not need real tools or the real gateway: unit, loop and server integration tests with the scripted fake model, the fake provider and a stand-in registry. Test counts and command output are in the completion report. Decisions are in [ADR-0025](../../adr/0025-tool-discovery.md).

Deviations from the PRD wording:
- `selectTools(query, catalog, config, discoveredIds)` takes a query object, the config and the ids found so far in the run, not `(userText, catalog, limits)`.
- Essential tools come from a config list at the composition root (empty now), not from tool metadata, so an MCP tool cannot claim essential status.
- When every eligible tool fits under the cap, all are offered and `search_tools` is hidden.
- `search_tools` is registered only when another tool exists, so an empty registry still sends no `tools` key.
- Russian and Ukrainian match through tool keywords only. Normalization covers German and English.

What later PRDs inherit:
- P3-07: with fewer tools than the cap everything is offered and `search_tools` stays hidden.
- P4-05: add German, English, Russian and Ukrainian keywords to the Obsidian tools, and decide which tools are essential.
- P7-06: provide `isHealthy` for the selector config.
- P5: `search_tools` captures the server-wide granted permissions. Make them per run.

Not done (user): the live checks (P3-06 table in `docs/live-checks.md`), possible only once real tools exist. Open question: whether 12 is a good cap against real schema sizes.
