# P5-02 — Approval records and argument hashing

**Phase:** 5 · **Depends on:** P5-01 · **Size:** M

## Goal
Durable approval records bound to the exact tool call, with verification at execution time.

## Scope
- Migration: `approvals` (spec §12.2): run, tool execution, argument hash, summary, status (`pending`, `approved`, `rejected`, `expired`, `revoked`, `consumed`), created, expires, decided, decision actor.
- Canonical JSON serialization (sorted keys, stable numbers) and a SHA-256 hash of tool ID plus arguments.
- `ApprovalService`: `request(execution)`, `decide(id, decision, actor)`, `verifyForExecution(id, tool, args)`, `revoke(id)`, `expireDue()`.
- Verification (spec §9.5): recompute the hash, check the status is approved, not expired, not consumed, and the tool is still enabled with its permissions. The approval is single-use and is marked `consumed` in the same transaction as the execution start.
- Human-readable summary generated from tool metadata, never from model-written text alone.

## Out of scope
Pausing and resuming runs (P5-03), UI (P5-04).

## Design
- Hashing and verification are pure functions with property tests. The service is the only writer of approval status.
- Status changes use compare-and-swap in SQL, to stop double-approve and double-consume races.

## Tasks
- [ ] Migration, canonicalization, hash, repository, service.
- [ ] Tests: changed argument is rejected, expired is rejected, replay of a consumed approval is rejected, concurrent consume lets exactly one win, key order or whitespace does not change the hash.

## Acceptance criteria
- Approval for modified arguments is rejected.
- Expired and revoked approvals are rejected.
- Each approval can authorize exactly one execution.

## Verification
Unit and integration tests on a temp DB.

Spec refs: FR-006, §9.5, §12.2.
