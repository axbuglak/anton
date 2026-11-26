# P7-01 — Durable job queue

**Phase:** 7 · **Depends on:** P5-05 · **Size:** M

## Goal
A SQLite-backed job queue with leases, so work survives restarts and is never claimed twice.

## Scope
- `packages/jobs`. Migration: `jobs` (spec §12.2): type, payload JSON, status, scheduled at, attempts, max attempts, lease until, idempotency key, last error, timestamps. Add `job_attempts` for the per-attempt history.
- States (spec §13.3): queued, scheduled, running, awaiting_approval, succeeded, failed, cancelled.
- `JobQueue`: `enqueue`, `claimNext(workerId, leaseMs)`, `heartbeat`, `complete`, `fail`, `cancel`.
- Claiming is atomic (a single SQL statement or transaction), so two workers cannot take the same job.
- Worker loop: poll with a small interval, run the handler for the job type, and extend the lease for long jobs.
- Recovery on boot: running jobs with an expired lease go back to queued (attempt counted).

## Out of scope
Cron-like schedules (P7-02), retry policy details (P7-03).

## Design
- Handlers are registered by job type in a `JobHandlerRegistry` (**Command** pattern: the payload describes the action). Handlers receive typed, validated payloads.
- The worker is in-process. Nothing else about the design assumes it, so it could move to a separate process later.

## Tasks
- [ ] Migration, queue, worker loop, handler registry.
- [ ] Tests: concurrent claim lets exactly one win, lease expiry recovery, a restart with queued jobs, cancel while running, a handler exception is recorded.

## Acceptance criteria
- Jobs survive a restart.
- No job runs twice concurrently.
- Every attempt is recorded.

## Verification
Enqueue jobs, kill the server mid-run, restart, and check they finish.

Spec refs: FR-007, NFR-003, §13.2–§13.4.
