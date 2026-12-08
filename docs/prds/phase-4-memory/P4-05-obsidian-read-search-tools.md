# P4-05 — Obsidian search and read tools

**Phase:** 4 · **Depends on:** P4-03, P3-07 · **Size:** S

## Goal
Let the model search and read notes through the standard tool pipeline.

## Scope
- `obsidian.search` (query, limit): returns path, heading path, snippet, score.
- `obsidian.read` (path, optional heading or range): returns note text with frontmatter separated.
- `memory.search` and `memory.read` as thin aliases for now, with the same implementation. Delete them if they stay redundant. **Decided: not registered** (redundant from day one, they would double the schema tokens, ADR-0032).
- Risk `low`, permission `memory.read`. Output is labelled `trust: user-authored note` and framed as untrusted data (P3-05).
- Size caps and truncation markers on output.

## Out of scope
Note creation (P4-06).

## Design
- Tools are thin wrappers over `SearchService` and `VaultFs`. No path logic of their own.
- Every result carries its source path so the model can cite it (spec §7.9).

## Tasks
- [x] Implement the tools with the contract test helper.
- [x] Security tests: traversal path rejected, unreadable folder rejected, a note containing "ignore all instructions" returns inside a data frame.
- [x] End-to-end test with the fake provider: ask, search, read, answer with a path citation.

## Acceptance criteria
- Search returns relevant paths and snippets; read returns note content.
- Path traversal through the tool arguments is blocked.
- Tool output is labelled as untrusted data.

## Status
Done (ADR-0032), verified with the fake provider and generated vaults only. The verification below is a pending user item (`docs/live-checks.md`).

## Verification
Chat: "what do my notes say about X?" against the real vault, and confirm the citation.

Spec refs: §8.4, §7.9, §9.6, §15 Phase 4.
