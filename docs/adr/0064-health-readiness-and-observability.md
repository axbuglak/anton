# ADR-0064: Health, readiness, system status and the recovery drill

- Status: Accepted
- Date: 2026-12-11

## Context

P10-03 must show whether the deployed instance is healthy and prove it recovers after a kill. `GET /api/v1/health` is public liveness (ADR-0042, ADR-0060) and reports nothing about dependencies. The container `HEALTHCHECK` (ADR-0060) has no cookie, and `docker ps` must flip when the database is unavailable. Integration health is its own concern and must not take the server out of rotation (ADR-0056). Job leases, run reconciliation and approval persistence already exist (ADR-0020, ADR-0039, ADR-0050, ADR-0051).

## Decision

- **Liveness stays as is**: `GET /api/v1/health`, cheap, no dependency, public.
- **Readiness**: `GET /api/v1/ready` (and `HEAD`), public. It checks that the database answers `SELECT 1`, that the applied schema version equals the newest migration this build ships, that the job worker is alive, and reports whether a model provider is wired (a configuration check, never a paid call). 200 when ready, 503 otherwise. The PUBLIC body is `{status: "ready"|"not_ready"}` only, so an anonymous caller cannot learn which part failed. The per-check detail `{database, migrations, provider, worker}` (`ok`, `fail` or `n/a`) is in the authenticated `/system/status`. Both are strict Zod schemas in `packages/shared`. A worker that does not exist, and a provider that is not configured by design, are `n/a` and do not fail readiness: running without a model is a valid mode, and a restart loop under autoheal, Swarm, Kubernetes or `depends_on: service_healthy` would be wrong for it. Integration health is never an input.
- **Why `/ready` is public**: the `HEALTHCHECK` and any local probe have no cookie, and the body is closed words only, equal in sensitivity to `/health` (a 503 already says the server is unwell). The route-enumeration tests list it explicitly: `PUBLIC_ROUTES` is now health and ready (GET and HEAD), auth status and pairing. Everything else, including an unknown path, is still default deny.
- **Container health follows readiness**: `Containerfile.production` and `compose.production.yaml` call `/api/v1/ready`, so the state flips when the database is unavailable.
- **Worker liveness**: `createJobWorker` keeps an in-memory `lastAliveAtMs` (marked at start, on every poll tick, and on every lease heartbeat of a running job) and an `aliveIntervalMs` (the larger of the poll interval and a third of the lease). Stale means more than 3 intervals without a mark. It is a read-only addition: no queue, schema or claim behaviour changed. `wireJobs` exposes it through a port.
- **System status**: `GET /api/v1/system/status`, authenticated (not in `PUBLIC_ROUTES`, covered by the 401 sweep). It returns uptime, process memory, schema version, readiness, DB file size, `-wal` file size, free disk of the data directory (statfs), a log size that is `null` (logs go to stdout and Docker or the host rotates them), job counts by status, failed jobs, jobs dead-lettered in the last 24 hours, integration status counts (closed words), a coarse build (package version and Node major), and provider call counts, error counts by closed kind and p50 and p95 latency. Strict Zod schema, numbers and closed words only. It reads existing tables and services and adds **no durable state and no migration**.
- **Provider metrics** are an in-memory counter and a bounded ring (200 samples), fed by the same `CallEvent` hook as `createProviderCallLogger`, reading `status`, `errorKind` and `latencyMs` only. They reset on restart and say so (`since`). One event is one attempt, so a retried call counts more than once.
- **Prometheus text endpoint: skipped.** The JSON status is enough for one user, and a second surface is more to secure. Revisit with a measured need.
- **Logs**: correlation already exists (the Fastify request id is `requestId` on every request line and in the `x-request-id` response header, and run lines carry `runId`); a test pins both. The deployed logger now masks every configured secret as a literal inside any string: the Brave key and `ANTON_REDACTION_LITERALS` were added next to the gateway key and the VAPID private key (they were masked in model requests but not in logs). A test starts the real `startServer` with the real `loggerOptionsFor(config)` and request logger, plants canaries on the chat, tool, approval and error paths, and walks the config for every secret-named value and the redaction literals, so a token a later PRD adds to the config is covered when it is named like a secret.
- **Disk-growth watch**: every 15 minutes (injectable timers) it compares DB size, WAL size and free space of the data directory with `ANTON_DISK_WARN_DB_MB` (1024), `ANTON_DISK_WARN_WAL_MB` (256) and `ANTON_DISK_WARN_FREE_PERCENT` (10); 0 turns a warning off. A crossing raises one notification through the existing `notifyIntegrationError` with the fixed label `disk` and a closed code (`db_size`, `wal_size`, `free_space`): no new notification kind, so no migration. A warning is armed again only after its value is back under the threshold. It never deletes, truncates or checkpoints.
- **WAL checkpoint: not automated.** `wal_checkpoint(TRUNCATE)` can block behind a reader and needs a busy policy; SQLite checkpoints on its own and the backup path (ADR-0061) already checkpoints. A large WAL is reported and the user decides. Revisit if the benchmark shows WAL growth.
- **Recovery drill**: `pnpm recovery:drill` (`infrastructure/scripts/recovery-drill.mjs`) starts the real server wiring with a scripted fake model (`src/dev/recovery-drill-server.ts`, excluded from the build, refuses production) on a temp data directory, pauses one run on a `schedule.create` approval, stalls another mid-answer, SIGKILLs the server, queues one replay-safe and one non-replay-safe running job and an effect marker through the real queue library while it is down, restarts, and checks nine closed outcomes: the stalled run is `interrupted`, the waiting run is kept, the approval is pending and decidable exactly once, the run resumes, readiness is 200, the replay-safe job's attempt is `lease_expired` and it is requeued, the non-replay-safe job is `interrupted_not_replayed` with one attempt, and the effect marker count is unchanged with no schedule created. The verification logic is pure (`recovery-drill/verify.mjs`) and unit tested with fakes. The result holds closed check names only.

## Alternatives

- Make `/ready` authenticated and give the container a token: puts a credential in the image or compose file. Rejected.
- Make the `HEALTHCHECK` liveness only: `docker ps` would stay healthy with the database gone, which the PRD forbids.
- A new `system_warning` notification kind: needs a migration and a shared enum change for one label. Rejected.
- A heartbeat table for the worker: durable state for a fact only this process needs. Rejected.

## Consequences

- One more public route, with a closed body. A reviewer sees it in `PUBLIC_ROUTES` and in the allowlist test.
- A container without a model is healthy (`provider: n/a`); chat answers 503 `model_unavailable`. `/health` is the liveness probe (restart me), `/ready` the readiness probe (route to me, and the container health state); orchestrators use `/health` for restarts and `/ready` for traffic.
- The status response is parsed through its strict schema before sending: a divergence answers 500 and logs the code `system_status_invalid`.
- `--out` of the drill is a relative path inside `storage/` only (absolute and `..` refused, exit 2), and the spawned server is tracked and killed on SIGINT, SIGTERM and exit.
- Log masking runs before the 2000-character cut, so a secret straddling the cut is not left as a prefix.
- The disk warning notifies once per boot when a threshold is still crossed after a restart (the in-memory armed state resets). Accepted.
- Counters reset on restart. The status is a view, not a history.
- The drill is verified locally against a temp directory and a fake model only. The target-host run and the `docker kill` variant are user checks (`docs/live-checks.md`).
