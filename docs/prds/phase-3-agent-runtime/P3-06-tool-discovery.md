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
- [ ] Implement the selector and the `search_tools` tool.
- [ ] Tests: cap enforced, disabled tools never returned, determinism, multilingual keywords (German, English) work with simple normalization.
- [ ] Log which tools were offered (IDs only) per run.

## Acceptance criteria
- Tool count per request never exceeds the cap.
- A query such as "search my notes" surfaces the `obsidian.*` tools once they exist.
- The same input always yields the same list.

## Verification
Unit tests, plus an inspection of the offered tool list in the debug logs.

Spec refs: §6.6, §8.6.
