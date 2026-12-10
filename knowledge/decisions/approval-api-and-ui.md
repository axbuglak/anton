---
type: Decision
title: Approval API and UI (P5-04)
description: "Approval routes with a fixed server actor and a hash echo, exact arguments served only in the pending detail after a re-hash, an approval card, a header badge and an approvals list, no optimistic updates."
tags: [approvals, security, api, ui, p5-04]
generated: { by: agent/cli, at: "2026-12-10T09:19:23Z" }
status: stable
---

Recorded in docs/adr/0040-approval-api-and-ui.md (ADR-0040). Verified with the fake provider, generated vaults, temp SQLite and jsdom only. The real gateway and a real browser have not decided an approval.

## Decision
- Routes: GET /api/v1/approvals (closed status filter, default pending), GET /api/v1/approvals/:id, POST approve and reject. The actor is the server constant user, bodies are strict, no bulk and no remember route. A foreign Origin is refused by the existing policy.
- Results: decided, 404 unknown id, 409 approval_stale, approval_expired or approval_hash_mismatch with fixed text. An echoed hash that differs is refused before anything changes.
- Exact arguments: only in the detail of a pending approval, read at request time from the persisted paused tool call, re-parsed and re-hashed with hashToolCall and required to equal the approval hash, redacted, capped at 8000 characters with a truncated flag. Never in lists, events, logs or rows. If the hash differs or the call is missing, no arguments and no Approve.
- UI: approval card inline in the chat, header badge and /approvals list, plain text only through displayText, no autofocus on Approve, destructive styling at medium and high risk, no optimistic updates, countdown from server expiresAt with an injectable clock.

# Related Concepts
- [Run pause and resume on approval (P5-03)](run-pause-and-resume.md)
- [Approval records and argument hashing (P5-02)](approval-records-and-hashing.md)
- [Policy engine and approval hard stop (P5-01)](policy-engine.md)
- [Approval integrity](../requirements/approval-integrity.md)
