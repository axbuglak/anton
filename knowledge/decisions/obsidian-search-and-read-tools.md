---
type: Decision
title: Obsidian search and read tools (P4-05)
description: "obsidian.search and obsidian.read as thin low-risk memory.read tools over SearchService and VaultFs, registered only with a vault, capped output with a continuation notice, typed error results, no memory.* aliases."
tags: [obsidian, memory, tools, security, p4-05]
generated: { by: agent/mcp, at: "2026-12-09T09:00:00Z" }
status: stable
---

Recorded in docs/adr/0032-obsidian-search-and-read-tools.md (ADR-0032). Verified with the fake provider and generated vaults only. The real gateway has never been offered these tools (pending user item in docs/live-checks.md).

## Decision
- `obsidian.search` (query, limit) wraps the search service. `obsidian.read` (path, optional heading or line range) passes the path unchanged to `VaultFs`, so there is no path logic in the tool. Strict Zod schemas with length and integer bounds.
- Risk `low`, permission `memory.read` (already in the vocabulary). Results carry `trust: "user-authored note"` and the pipeline frame escapes `<`, `>` and `&`, so a note cannot close the frame. Note text, snippets and headings are data fields only.
- Read output is capped at 8000 characters per call, measured after JSON and frame escaping; a result carries `next` (line and character offset) that continues with no gap or overlap. Frontmatter is returned separately (P4-02 parser).
- A refused read is a normal result with a fixed code (invalid_path, not_found for missing, excluded and outside paths alike so existence cannot be probed, too_large, heading_not_found, range_out_of_bounds), never the path sent, because a thrown error would reach the model only as "the tool failed".
- Registered in the composition root only when a vault opened. The memory service is created before the chat services so discovery sees the tools. The server grants `memory.read` to runs exactly then (temporary until P5 per-run grants).
- No `memory.search` or `memory.read` aliases: same implementation would double schema tokens and blur tool selection.

## Residual risks
Hostile note text can still try to steer the model: the frame and label are mitigations, not a boundary. Real gateway and real vault behavior unobserved.

# Related Concepts
- [FTS5 index and the memory package (P4-03)](fts5-index-and-memory-package.md)
- [Vault access and safe paths (P4-01)](vault-access-and-safe-paths.md)
- [First native tools (P3-07)](first-native-tools.md)
