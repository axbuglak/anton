# P5-05 — Audit events

**Phase:** 5 · **Depends on:** P5-02 · **Size:** S

## Goal
An append-only audit trail that can reconstruct what happened without copying private content.

## Scope
- Migration: `audit_events` (spec §12.2): actor, event type, resource type and ID, metadata JSON, timestamp.
- `AuditLog.record(event)`, called from the run machine, the tool pipeline, the policy engine and the approval service.
- Event types: run started and finished, provider and model used, tool requested and executed, policy decision with its reason, approval created, decided, consumed and expired, side-effect outcome, errors and retries, settings changes.
- Metadata carries IDs, hashes, sizes and statuses, never note bodies, prompts, email text or secrets. A schema per event type enforces that.
- `GET /api/v1/audit` (filters by run, type, time) and a small read-only view in the UI.
- Retention setting. Audit rows are never edited, only pruned by a documented job.

## Out of scope
Exporting to external systems.

## Design
- **Observer**: audit listens to domain events where possible, instead of being sprinkled across modules. Direct calls are used only where a decision must be recorded atomically with its state change (same transaction).
- Metadata schemas are strict (Zod `strict()`), so a stray field fails in tests.

## Tasks
- [ ] Migration, service, event schemas.
- [ ] Wire all emit points.
- [ ] Tests: a full approval flow produces the expected ordered events, a secret planted in tool arguments never appears in audit metadata, audit writes are in the same transaction as the state change.

## Acceptance criteria
- Approval and execution are auditable end to end.
- No sensitive content in audit rows (tested).
- The audit API returns a run's timeline.

## Verification
Run the approval flow, and read the audit timeline for that run.

Spec refs: §9.10, NFR-005, §12.2.
