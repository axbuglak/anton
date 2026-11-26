---
type: Decision
title: Obsidian vault access policy
description: Read the whole vault except excluded folders; write only inside Anton/ and never touch user notes.
tags: [obsidian, vault, policy, paths]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

Delegated to the assistant by the user on 2026-11-26.

## Policy
- Readable: the whole vault except .obsidian/, .trash/ and any folder in OBSIDIAN_EXCLUDE (the user should list private folders such as finance or health).
- Writable: only the Anton/ folder inside the vault. Anton never edits or deletes notes the user wrote. Notes it creates carry created_by: anton in frontmatter.
- Never overwrite: name collisions get a numeric suffix. Writes are atomic (temp file then rename).
- All paths go through one resolver that rejects .., absolute paths, null bytes and symlinks leaving the vault.
- Note creation requires approval by default once the policy engine exists.

## Why
Reading is low risk and makes search useful. Confining writes means a model mistake or prompt injection can add at most one reviewable file in one place.

Needs from the user: only OBSIDIAN_VAULT_PATH.

# Related Concepts
- [Security invariants](../requirements/security-invariants.md): path and write restrictions enforce the invariants
