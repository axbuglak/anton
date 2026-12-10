# ADR-0063: Host benchmark script and hardware recommendation

- Status: Proposed (the hardware recommendation waits for measurements; the choice is the user's after real runs)
- Date: 2026-12-10

## Context

P10-05 chooses the Linux host from measurements before anything is bought (spec 14.4, 18.4). The spec prefers a mini-PC only as a preliminary hypothesis. No run on real candidate hardware exists yet, so no recommendation can honestly be made.

## Decision

- **A repeatable script**: `infrastructure/scripts/benchmark-host.mjs` (`pnpm bench:host`), plain Node with no dependency, writes a JSON result with `schemaVersion` 1 and a hand validator. It spawns the built server on a free loopback port with a temp database and a minimal environment, generates its own vault (the fixed-seed generator of `memory:bench`), and removes its temp directory on success, failure and SIGINT or SIGTERM. `--compare a.json b.json` prints a table.
- **Measured**: startup to healthy, restart recovery (SIGTERM, restart on the same database), idle and burst-peak RSS, cold and unchanged FTS indexing, in-process search latency, SQLite write and read latency (p50, p95, nearest rank), and disk growth per generated conversation extrapolated per day with a stated, overridable assumption (20 conversations per day, a floor because tool, audit and index rows are not generated).
- **Not measured, recorded as such with a reason**: first-token latency (the gateway's, the script never calls it; with `ANTON_LIVE_TESTS=1` the timing is still manual, `pnpm provider:ask`), and local embeddings, local STT and OCR (a per-workload checklist in the JSON, run by hand).
- **Privacy**: the result holds architecture, CPU model and count, RAM, Node version and OS release only. No host name, user name, address, path or environment value.
- **Recommendation (hypothesis, unverified)**: a Raspberry Pi suits a cloud-inference-only assistant; a mini-PC suits local STT, embeddings and OCR. The decision matrix in `docs/14_DEPLOYMENT_AND_OPERATIONS.md` is filled from real runs and this ADR is then revised and accepted by the user. Until then no hardware is recommended.

## Alternatives

- **Benchmark inside the server or Vitest**: couples measurements to test config and hides the host from the numbers; a standalone script runs on a bare candidate with only Node and a build.
- **A load-testing tool (k6, autocannon)**: a new dependency for a burst of a few hundred requests; `fetch` is enough.
- **Calling the gateway for first-token latency**: measures the network and the provider, not the host, and needs a secret.

## Consequences

- Numbers are comparable across machines only at the same sizes and script version; the sizes are stored in the result.
- Peak RSS is sampled with `ps` at request boundaries and a 50 ms timer, so a short spike can be missed. It is a lower bound.
- The burst uses the conversation endpoints only (no model), so it shows the server's own footprint, not a model round trip.
- Nothing here proves the hardware choice. Running it on each candidate is a user task (`docs/live-checks.md`).
