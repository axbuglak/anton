# ADR-0050: Durable job queue

- Status: Accepted
- Date: 2026-12-10

## Context

Spec 13.2 to 13.4 and FR-007 need work that survives a restart and is never run twice at once. CLAUDE.md forbids Redis, Kafka and RabbitMQ without a measured need. A job can act on the world, so it must not become a way around policy and approvals. P7-01 builds only the queue; schedules (P7-02) and retry policy (P7-03) come later.

## Decision

- **Tables** (`migration 0011_jobs.sql`): `jobs` (type, JSON payload and its SHA-256, status, `scheduled_at`, `attempts`, `max_attempts`, `replay_safe`, lease owner and end, `current_attempt_id`, `cancel_requested`, `approval_id`, idempotency key, closed `last_error_code`, timestamps) and `job_attempts` (one row per claim, including one cut short by a crash). CHECK constraints keep rows coherent (a running row has a lease, a final row has `finished_at`). The status list repeats the domain list, linked by a test.
- **Atomic claim**: `claimNext` is one `BEGIN IMMEDIATE` transaction that picks the oldest due row and flips it with `UPDATE ... WHERE status IN ('queued','scheduled')`. Two connections cannot both win (tested on a file database).
- **Fencing token**: the claim carries the attempt id, and `heartbeat`, `complete`, `fail`, `awaitApproval` and `finishCancelled` all compare-and-swap on `status = 'running' AND current_attempt_id = ?`. A worker whose lease was recovered cannot finish the claim that replaced it, even under the same worker id.
- **Never replayed blindly**: `replay_safe` defaults to false. Recovery requeues a running job only when it is replay safe and has attempts left. Otherwise it is `failed` with `interrupted_not_replayed` (the job may already have acted). At boot recovery runs with `ignoreLease`, because no worker of this process exists yet. A running job whose cancel was requested ends `cancelled`. A graceful stop aborts the handler and leaves the row to recovery, so shutdown never replays.
- **Idempotent enqueue**: a unique index on `(type, idempotency_key)`. The same key returns the existing job unchanged (`created: false`).
- **Worker**: in process, polls, validates the payload against the handler's Zod schema, heartbeats every third of the lease and aborts the handler through an `AbortSignal` on cancel or a lost lease. A handler exception is stored as the closed code `handler_error` (a `JobPermanentError` carries its own code and is never retried). The exception message is never stored or logged.
- **Acting jobs use the pipeline**: a handler receives a `JobToolCaller` port and has no other way to act. The port returns `completed`, `awaiting_approval` (the handler returns it and the job pauses as `awaiting_approval` with the approval id, without using an attempt), `denied` or `failed`. `resolveApproval` resumes (`queued`) or ends (`failed`, `approval_rejected`) the job. `wireJobs` supplies a deny-all caller until a later PRD connects the real pipeline, so no job can act today.
- **Privacy**: the payload can hold user text. Logs and worker events carry job id, type, attempt, status and a closed code only. Nothing writes the payload to audit or logs. The audit trail for job side effects arrives with the tool pipeline, which already audits per call.
- **Wiring**: `apps/server/src/wire-jobs.ts`, one call in `start-server.ts`; the worker stops before the memory service and database. New id prefixes `job` and `jat`.

## Review follow-ups

- A `JobPermanentError` code that is not a closed code falls back to `handler_failed`, and if settling throws the worker makes a best effort `fail` with that fallback, so a job is never left running without a heartbeat.
- The worker recovers expired leases (no `ignoreLease`) on a timer (`recoverIntervalMs`, default 15 s, cleared on stop).
- `resolveApproval(jobId, approvalId, approved)` refuses a different approval id. Pauses do not use an attempt, so `pauses` is capped at 5, then the job fails with `too_many_approval_pauses`. The queue does not know whether an approval was decided and consumed: the real wiring (a later PRD) must verify that before calling it, and must reject the linked approval when an `awaiting_approval` job is cancelled.
- A cancel requested before a pause cancels the job. A handler that returned normally before the abort is recorded as succeeded (its effects happened), not cancelled.
- The same `(type, key)` with another payload hash throws `JobIdempotencyConflictError`.
- Recovery uses two statements so each can use the partial index. `pruneFinished(olderThan)` deletes final jobs and their attempts in one transaction. Wiring it to a retention setting is left to P7-03 or a later PRD.
- Skipped: nit items from the reviews.

## Alternatives

- A separate broker (Redis, Kafka): rejected by project policy and unneeded for one process.
- Replaying every expired job: rejected, an interrupted job that sent something would repeat it.
- Lease owner alone as the compare-and-swap key: rejected, a restarted worker reuses its id.

## Consequences

- Jobs survive restarts and no job runs twice concurrently. Every attempt is on record.
- Handlers that act must be written as idempotent or be left `replay_safe: false`.
- The worker is one in-process loop that runs one job at a time. Parallelism and a separate process are possible later because all state is in SQLite.
