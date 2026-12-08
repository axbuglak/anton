---
type: Decision
title: Vault access and safe paths (P4-01)
description: "A read-only VaultFs in integrations/obsidian with one resolveVaultPath (lexical parse, policy, realpath containment, policy again on the real path), a case and NFC folded deny list, a size cap and typed errors with fixed messages."
tags: [obsidian, vault, paths, security, p4-01]
generated: { by: agent/mcp, at: "2026-12-08T09:00:00Z" }
status: stable
---

Recorded in docs/adr/0028-vault-access-and-safe-paths.md (ADR-0028). Verified on generated temp vaults only. The real vault was never touched, its path is a pending user item, and nothing is wired into the server yet (P4-05).

## Decision
- `integrations/obsidian` (`@anton/integration-obsidian`): `VaultFs` with `listNotes`, `statNote`, `readNote`; read-only, Node built-ins only.
- `resolveVaultPath` is the only path builder: reject NUL, backslash, absolute, `..` and encoded separators; policy check; `realpath` must stay inside the real root; policy check again on the real location.
- Deny list `.obsidian/`, `.trash/`, `OBSIDIAN_EXCLUDE`, matched by whole segments after NFC and lower-casing. Write check `canWrite` is only a pure function: a file inside an exact-case `Anton/`. No write operation yet.
- Size cap 1 MiB per read (checked on stat and while reading), listing cap 100 000 notes, link loop and depth guards. Errors are `VaultError` with fixed messages and no paths.
- Config: `OBSIDIAN_VAULT_PATH` (absolute, optional, unset disables the integration) and `OBSIDIAN_EXCLUDE` in `config.obsidian`.

## Residual risks
Check-then-read gap if someone else can swap files in the vault, iCloud placeholder files, and a real vault with unusual names are unobserved.

# Related Concepts
- [Obsidian vault access policy](obsidian-vault-policy.md)
- [First native tools](first-native-tools.md)
