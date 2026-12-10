---
type: Decision
title: Run pause and resume on approval (P5-03)
description: "A call that needs approval pauses the run durably as awaiting_approval, resumeRun re-enters the same runAgent from stored rows after one compare-and-swap, files.write and memory.write are per-call grants only a consumed approval supplies, startup keeps waiting runs, expiry sweep, memory.remember oracle closed."
tags: [approvals, security, agent-loop, pause, resume, p5-03]
generated: { by: agent/cli, at: "2026-12-10T08:08:54Z" }
status: stable
---

Recorded in docs/adr/0039-run-pause-and-resume.md (ADR-0039). Verified with the fake provider, generated vaults and temp SQLite files with a real restart (a new composition over the same file) only. The real gateway has never paused a run, and there is no approval API or UI until P5-04.

## Decision
- New run edge tool_running to awaiting_approval. The executor has executeOrPause: a call policy sends to approval returns a pending approval, writes no execution row and runs nothing. The loop persists the run state, publishes approval.required (ids, tool ID, risk, server summary, expiry, never arguments), returns an awaiting_approval outcome, and the server releases the slot, the deadline timer and every promise.
- resumeRun re-enters the SAME runAgent with a resume input rebuilt from stored rows only. One compare-and-swap from awaiting_approval to tool_running means two resumers have one winner. The pipeline re-checks everything, looks the approval up by tool and hash, and consumes it in place of begin in the transaction of its own. Declined, revoked or expired approvals give the model fixed texts and the run continues.
- Run-state rule tightened: decide needs awaiting_approval, consume needs tool_running. stale means nothing changed. No migration was needed.
- files.write and memory.write are never in a run grant. They are offered and per-call grantable: a policy allow on a tool with a missing grant is denied, so a policy file cannot stand in for an approval.
- Startup: awaiting_approval runs stay, executing runs and calls are interrupted and never replayed. An expiry sweep (startup and every 30 seconds, injected clock) publishes approval.decided and resumes runs with expired.
- decideApproval is an application use case (decide, event, resume), no HTTP route and no approve-all until P5-04.
- memory.remember answers saved and already_exists with one text and rejected_before like topic_denied.

# Related Concepts
- [Approval records and argument hashing (P5-02)](approval-records-and-hashing.md)
- [Policy engine and approval hard stop (P5-01)](policy-engine.md)
- [Bounded agent loop](bounded-agent-loop.md)
- [Durable run state machine](durable-run-state-machine.md)
- [Tool execution pipeline](../architecture/tool-execution-pipeline.md)
- [Approval integrity](../requirements/approval-integrity.md)
- [Approval API and UI (P5-04)](approval-api-and-ui.md)
