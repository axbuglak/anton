# P10-05 — Hardware benchmarking

**Phase:** 10 · **Depends on:** P10-01 · **Size:** M

## Goal
Choose the Linux host (mini-PC or Raspberry Pi) from measurements, before buying. This completes the roadmap.

## Scope
- A repeatable benchmark script run on the Mac as a baseline and on each candidate (spec §14.4, §18.4): startup time, idle RAM, peak RAM during a model request, indexing and FTS query latency on the real vault size, first-token latency (mostly the gateway), SQLite latency, restart recovery time, disk growth per day of use.
- Heavy optional workloads measured separately: local embeddings (P4-11), local STT (P8-03), and later OCR. Record whether each fits comfortably.
- A decision matrix: which features each hardware option can support. The conclusion is that the Pi suits a cloud-inference-only assistant, and the mini-PC suits local STT, embeddings and OCR, or it is revised by the data.
- Run the full Docker deployment on the chosen machine, execute the P10-03 recovery drill and the P10-02 restore drill there, and record the results.
- Final Phase 10 checklist.

## Out of scope
Buying hardware, running a local LLM.

## Design
- The benchmark is a script in `infrastructure/scripts/` writing a JSON result, so runs are comparable and can be stored in the docs.

## Tasks
- [ ] Benchmark script and a results table in `docs/14_DEPLOYMENT_AND_OPERATIONS.md`.
- [ ] Run on the Mac and on every candidate the user has access to.
- [ ] ADR with the hardware recommendation.
- [ ] Final run of the deployment, recovery and restore drills on the chosen host.

## Acceptance criteria (phase 10 gate)
- Deployment is reproducible on the chosen Linux host.
- Restart recovery works and the backup restore is tested.
- No internal ports are exposed publicly.
- Resource usage is measured and documented, and the hardware decision is backed by the numbers.

## Verification
Compare the benchmark JSON between machines, and review the ADR with the user.

Spec refs: §14.4, §17.3, §18.4, NFR-006, §15 Phase 10.
