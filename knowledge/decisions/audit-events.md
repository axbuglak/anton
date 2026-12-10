---
type: Decision
title: Audit events (P5-05)
description: "Append-only audit_events table with strict per-event metadata of ids, hashes and reason codes, fail-closed same-transaction writes for approvals and policy decisions, best-effort telemetry, a read-only API and view, retention prune through a gate row."
tags: [audit, security, approvals, p5-05]
generated: { by: agent/cli, at: "2026-12-10T10:09:49Z" }
status: stable
---

Recorded in docs/adr/0041-audit-events.md (ADR-0041). Verified with the fake provider, generated vaults, temp SQLite and jsdom only.

## Decision
- Table audit_events (migration 0009): closed actor, event type and resource lists repeated in SQL CHECKs and linked by a test, metadata JSON capped at 1024 characters, no foreign key to runs.
- Strict metadata schema per event type in domain: ids, hashes, counts, statuses, reason codes only. The approval summary is stored as its length. A stray field is rejected.
- Fail closed (same transaction as the state change): approval created, decided, consumed, expired, revoked, and policy decisions. Best effort, logged by code: run started and finished, model used, tool requested and executed, side-effect outcome, errors and retries.
- Append-only: UPDATE always aborts, DELETE aborts unless the row is older than the cutoff in a single-row gate that only the prune function opens and closes inside one transaction. No route, tool or API prunes.
- ANTON_AUDIT_RETENTION_DAYS (default 365, 0 keeps all) prunes at start and daily, injected clock, unref timer.
- GET /api/v1/audit (runId, type, from, to, limit up to 200, cursor) and a read-only /audit view in plain text. settings.changed has a schema but no emit point yet.

# Related Concepts
- [Approval API and UI (P5-04)](approval-api-and-ui.md)
- [Approval records and argument hashing (P5-02)](approval-records-and-hashing.md)
- [Run pause and resume on approval (P5-03)](run-pause-and-resume.md)
- [Approval integrity](../requirements/approval-integrity.md)
- [Client authentication and sessions (P5-06)](client-auth-and-sessions.md)
