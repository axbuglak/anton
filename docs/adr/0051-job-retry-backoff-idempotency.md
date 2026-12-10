# ADR-0051: Job retry, backoff and idempotency

- Status: Accepted
- Date: 2026-12-10

## Context

P7-01 retried any handler error at once and treated a thrown error as retryable by default. P7-03 needs sensible retries with a delay, a bounded dead-letter state with a notification hook, and a way for handlers that act to never repeat a side effect when a job is delivered twice or replayed after a crash.

## Decision

- **Classification** (`retry-policy.ts`): `TransientError(code)` is retried, `PermanentError` (the existing `JobPermanentError`) never. Any other exception is `unknown`: retried up to `unknownRetries` attempts (default 1), then permanent. Both carry a closed code; an exception message is never stored, logged or audited.
- **Pure policy**: `decideRetry(error, attempt, policy) => { retry, delayMs }`. Delay is `baseDelayMs * factor^(attempt-1)`, capped at `maxDelayMs`, then reduced by up to `jitter` of itself (so it never exceeds the cap). `random` is injectable and clamped to [0, 1]. No retry at or beyond `maxAttempts`. The server uses `DEFAULT_BACKOFF` (1 s base, factor 2, 5 min cap, 20 percent jitter); a worker with no policy uses `NO_BACKOFF`.
- **Queue integration**: `fail(claim, code, { retry, delayMs })` puts a retry in `scheduled` with `scheduled_at = now + delay` (`queued` when the delay is 0), so it is not claimable early. A job that is not `replay_safe` is still never retried: replay safety stays the queue's decision, the policy only adds timing and classification.
- **Dead letter**: a job out of attempts, or failing permanently, ends `failed` with its payload, `last_error_code` and one `job_attempts` row per try (the code history). The worker calls the `onDeadLetter` port with ids, type, attempt count and the code list. No concrete notifier exists here (P7-05); the server wiring only logs ids. A throwing notifier is swallowed and reported as a closed code.
- **Idempotency** (`idempotency.ts`, migration `0013_job_retry.sql`): table `job_effect_markers (scope, idempotency_key)`. `runAtomic` runs a database effect and writes the marker in one transaction (exactly once, a crash leaves neither or both). `runChecked` checks the marker, runs an external effect, then writes the marker (at least once: a crash in between repeats once, so the target must accept the key or tolerate a repeat). `effectKey(job)` is the job's idempotency key or its id. Enqueue-level dedupe stays the `(type, idempotency_key)` unique index from P7-01.
- **User actions**: `cancel` is unchanged and also cancels a scheduled retry. `retryFailed(jobId)` reopens a `failed` job with one more attempt (`max_attempts = attempts + 1`), keeping history, bounded by `manual_retries` (max 5, CHECK-enforced) and the attempt limit. It refuses `approval_rejected`, `too_many_approval_pauses` and `interrupted_not_replayed`: those need a person to decide again through the approval path or a new job.
- **Schedule pause hook**: P7-02 pauses a repeatedly failing schedule by using the `onDeadLetter` notice (type and job id). Nothing is built here.

## Alternatives

- A retry table or in-memory timers: rejected, `scheduled_at` is already durable and survives restart.
- Storing messages for history: rejected, codes only.
- Marking effects only after the fact for everything: rejected for database effects, where one transaction is free.

## Consequences

- Jobs survive restart mid-backoff. A flaky handler waits longer each time and stops at the cap.
- Handlers that act must use the guard or stay `replay_safe: false`.
- `runChecked` is at-least-once by design and says so.

## Review follow-ups

- `retryFailed` refuses a job that is not `replay_safe` (`not_retryable`), whatever its failure code: a job that may have acted is not run again by a button.
- `pruneFinished` deletes the `job_effect_markers` of the jobs it prunes in the same transaction (matched on the effect key: the idempotency key, else the job id). A recurring job must put its slot or run id in the idempotency key (`daily-digest:2026-12-10`), never a fixed key, or every run after the first is skipped by its marker. `effectKey` documents this.
- `runAtomic` takes a synchronous effect (`SyncEffect`, an async function does not compile) and throws `invalid_input` at runtime when the effect returns a thenable, inside the transaction, so the write rolls back.
- The dead-letter port moved from the worker to the queue (`SqliteJobQueueDeps.onDeadLetter`), so ONE path covers every terminal `failed`: handler failure, no handler, bad payload, `too_many_approval_pauses`, `approval_rejected`, and recovery out of attempts or `interrupted_not_replayed`. It fires after commit, once per transition, detached (`Promise.resolve().then(...).catch(...)`, never awaited), so a slow, async or throwing notifier cannot block the loop or leave an unhandled rejection; a failure is reported as the closed code `dead_letter_notify_failed` through `onError`. P7-02 (pause a failing schedule) and P7-05 (notify) build on it.
- `createJobWorker` validates `backoff` with `createBackoffPolicy` at construction and fails fast.
- `runChecked` is at-least-once and not mutually exclusive: a crash between effect and marker repeats it, and two workers (or a replay racing a slow first run) can both pass the check. Use it only against a target that accepts the key or tolerates a repeat; prefer `runAtomic` for anything in SQLite.
