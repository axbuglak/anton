# P10-03 — Health, recovery, observability

**Phase:** 10 · **Depends on:** P10-01, P7-06 · **Size:** M

## Goal
Know whether the deployed instance is healthy, and prove it recovers by itself after a restart.

## Scope
- Separate `liveness` and `readiness` endpoints: readiness checks the DB, migrations, provider configuration (not a paid call each time), and the job worker heartbeat. Integration health is reported separately and does not fail readiness.
- Structured logs to stdout with rotation handled by Docker or the host. Correlation IDs are present. Redaction is verified in the deployed config.
- Minimal metrics: uptime, memory, DB size, queue depth, failed jobs, provider latency and error counts. A simple authenticated `/api/v1/system/status` is enough, and Prometheus is optional.
- Restart recovery drill: kill the container during a run, with an approval pending, and with jobs queued. Verify run reconciliation, approval persistence and job lease recovery (P3-01, P5-03, P7-01).
- Disk-growth watch: DB size, WAL size, log size, with a warning notification above a threshold.

## Out of scope
External monitoring stacks, tracing.

## Design
- The status endpoint reads from existing services. It adds no new state.

## Tasks
- [ ] Endpoints and checks, with tests.
- [ ] Recovery drill script and a recorded result.
- [ ] Thresholds and warnings.

## Acceptance criteria
- `docker ps` shows a correct health state, and it flips when the DB is unavailable.
- After a forced kill, nothing is lost and no side effect is repeated.
- No sensitive content in logs (a sampled check).

## Verification
Run the drill, and read the logs and the status endpoint.

Spec refs: NFR-003, NFR-005, §14.4, §18.3, §15 Phase 10.
