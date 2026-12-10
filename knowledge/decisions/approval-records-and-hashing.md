---
type: Decision
title: Approval records and argument hashing (P5-02)
description: "approvals table (migration 0008) bound to tool and a SHA-256 of canonical arguments, pure state machine, compare-and-swap, single-use consume in the execution-start transaction, ApprovalService in packages/policy with no caller until P5-03."
tags: [approvals, security, hashing, policy, p5-02]
generated: { by: agent/cli, at: "2026-12-10T08:10:59Z" }
status: stable
---

Recorded in docs/adr/0038-approval-records-and-hashing.md (ADR-0038). Verified with unit, contract, migration, two-connection lock tests, raw-SQL attack tests and temp SQLite only. P5-03 (ADR-0039) is the first caller.

## Decision
- One row in `approvals` per exact call: run, tool ID, a snapshot of the tool's permissions, the SHA-256 of `anton.tool-args.v1`, LF, tool ID, LF, canonical parsed arguments, a server-built summary (tool metadata plus server-declared fields, JSON-quoted, never model prose, capped at 300 characters), status, times and a closed actor (`user`). No arguments, note text or memory text is stored.
- Canonical JSON: keys sorted by UTF-16 code unit, no whitespace, finite numbers only, no Unicode normalization; undefined, functions, symbols, bigint, Date, Map, accessors (also on arrays), holes, Proxies (refused in the hash), cycles, too deep and over 1,000,000 characters are refused. A running budget stops shared-sub-object blowups early.
- State machine in `domain`; compare-and-swap UPDATE ... RETURNING; triggers in the migration block raw-SQL reopening, bound-field edits and a consume that points at a foreign execution. Consume and execution start are one transaction.
- `ApprovalService` in `packages/policy`. Two hash implementations share golden vectors in both test suites; the server hashes through the policy path only.
- The P5-03 items are done in ADR-0039: the run-state rule now needs awaiting_approval to decide and tool_running to consume, consume is not wrapped and not retried, and the memory.remember existence oracle is closed with one fixed result text.

# Related Concepts
- [Policy engine and approval hard stop (P5-01)](policy-engine.md)
- [Run pause and resume on approval (P5-03)](run-pause-and-resume.md)
- [Approval integrity](../requirements/approval-integrity.md)
- [Tool execution pipeline](../architecture/tool-execution-pipeline.md)
