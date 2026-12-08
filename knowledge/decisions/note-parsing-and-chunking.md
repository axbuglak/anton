---
type: Decision
title: Note parsing and chunking (P4-02)
description: "Pure parseNote and chunkNote in integrations/obsidian with an in-house safe frontmatter subset parser (no YAML dependency), heading-path chunks with exact offsets, size cap, and ids identical for identical input."
tags: [obsidian, parsing, chunking, security, p4-02]
generated: { by: agent/mcp, at: "2026-12-08T10:00:00Z" }
status: stable
---

Recorded in docs/adr/0029-note-parsing-and-chunking.md (ADR-0029). Synthetic fixtures only. The real-vault chunk-size check is a pending user item.

## Decision
- `parseNote(text)` never throws and keeps the original text; offsets index into it. Typed warnings carry codes only, never content.
- Frontmatter: small in-house subset parser, no dependency. Tags, anchors, aliases, nested maps and flow maps are refused with a warning, so nothing executes or expands. Caps: 64 KiB, 200 keys, 500 list items. Notes over 1 Mi characters are analyzed partially with a warning.
- `chunkNote(parsed, path, options)`: sections by heading, heading path `A > B > C`, max 1500 characters with 150 overlap, fenced code kept whole when it fits. Chunk id is `chk_` plus a sha256 prefix of path and offsets (same input, same ids; an edit shifts later ids). Limits: 4096-char body lines, 1024-char frontmatter lines, caps on headings, links, tags and chunks. Downstream must treat parsed strings as untrusted.

## Residual risks
Nested frontmatter is dropped. Inline tag regex can yield stray tags. Real vault shapes are unobserved.

# Related Concepts
- [Vault access and safe paths (P4-01)](vault-access-and-safe-paths.md)
