---
type: Decision
title: Controlled note creation (P4-06)
description: "obsidian.create and VaultFs.createFile: no-overwrite creation via same-folder temp file plus link(), sanitized names, fixed frontmatter, off by default and unable to run until the P5-01 policy exists."
tags: [obsidian, memory, tools, security, p4-06]
generated: { by: agent/mcp, at: "2026-12-09T11:00:00Z" }
status: stable
---

Recorded in docs/adr/0033-controlled-note-creation.md (ADR-0033). Verified on generated vaults and the fake provider only. Never run against a real vault or the real gateway (pending user item in docs/live-checks.md, and it needs P5).

## Decision
- `VaultFs.createFile` creates a NEW note and never overwrites. It re-parses the path, applies the allowlist and `canWrite`, walks the folder one segment at a time (lstat, no symlink, exact stored case, realpath inside `<root>/Anton`), writes a hidden `.tmp` file in the same folder with `O_EXCL|O_NOFOLLOW`, fsyncs it and publishes with `link()` then `unlink()`. `link` fails with EEXIST for any existing entry, so the final name only appears complete. `rename` is not used because it overwrites.
- File name from the sanitized title (NFC, no separators or hidden dot, no bidi or control characters, Windows reserved names, 120 bytes max, always `.md`). Collisions get ` 2`, ` 3` up to 500, case-insensitively.
- Anton frontmatter is a fixed block of machine-checked, quoted values (`created_by: anton`, `created_at`, optional `source_conversation`, `tags`). Model title and body appear only after the closing `---`.
- Policy conflict: the policy stub denies medium risk and no approvals exist. The tool is built and tested through the real pipeline with a test-only allow gate, registered only with `OBSIDIAN_WRITE_ENABLED=true` and a non-empty `OBSIDIAN_WRITABLE_FOLDERS`, and `files.write` is never in the blanket grant, so production cannot execute it until P5-01 (recorded TODO in that PRD). No interim bypass flag.
- The note is indexed at once through the serialized indexer, which coalesces the watcher's event. "Created by Anton" is the frontmatter line, no index column.

## Residual risks
A directory swapped for a symlink between the folder check and `link` can place one complete Anton-authored file in the link target before the post-check removes it (Node has no `linkat` with a directory fd). Hard links need a filesystem that supports them. Real sync clients unobserved.

# Related Concepts
- [Obsidian search and read tools (P4-05)](obsidian-search-and-read-tools.md)
- [Vault access and safe paths (P4-01)](vault-access-and-safe-paths.md)
- [Obsidian vault access policy](obsidian-vault-policy.md)
