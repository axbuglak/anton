---
type: Decision
title: Policy engine and approval hard stop (P5-01)
description: "packages/policy: pure ordered rule chain (deny beats require_approval beats allow), closed reason codes on tool_executions (migration 0007), declared folder rules, a user policy file read once that stops the server when invalid, and require_approval as a hard stop until P5-03."
tags: [policy, security, tools, approvals, p5-01]
generated: { by: agent/mcp, at: "2026-12-09T14:00:00Z" }
status: stable
---

Recorded in docs/adr/0037-policy-engine.md (ADR-0037). Verified with unit, integration and fake-provider tests only. The real gateway has never been offered the write tools (pending user item in docs/live-checks.md).

## Decision
- `packages/policy` imports `domain` and zod only. `evaluate(tool facts, validated args)` is pure and never throws: any throw, malformed fact or unknown risk is `deny` with `policy_error`. The result is `{ decision, reason }`, a closed list of 16 reason codes that name a rule and never an argument.
- Rules run in a fixed order that is also the precedence: denying rules, then approval rules, then allowing rules. `system.execute` always denied. Low risk allowed. Medium risk needs approval by default. High risk is blocked unless `highRiskEnabled`, then needs approval and is never allowed. A per-tool override can loosen low or medium tools and tighten any, never loosen high risk or beat a denying rule.
- Folder rules are declared per tool by the server and never guessed from argument names. `obsidian.create` is restricted to `OBSIDIAN_WRITABLE_FOLDERS` (none when writes are off). The folder parser refuses `%`, backslash, absolute and drive paths, `..` and invisible characters, and compares spellings exactly with no case folding or Unicode normalization, so it can only deny more than the vault. The user file can narrow a rule, never widen it.
- `ANTON_POLICY_FILE` is a user-written JSON file read once at startup, validated with a strict Zod schema. An unreadable or invalid file stops the server with a message that has key paths but never values. No tool reads or changes policy.
- The pipeline's `PolicyGate` takes the engine by injection from `apps/server`. Without an injected policy the gate denies everything. The old low-risk-only stub is deleted.
- **`require_approval` is a hard stop until P5-02 and P5-03**: the call is rejected, never runs, its row stores the decision and reason, and the model gets a fixed text saying approval is not available yet. So the default install still cannot write notes or save memories, and `files.write` and `memory.write` are never in a blanket grant.
- Review hardening: the user file narrows folders by intersection (never widens), facts are validated before any rule so an unknown risk cannot become allow, configs are deep-frozen and copied, the loader reads a regular file through its descriptor with a hard byte cap, startup errors print only fixed key names, the final guard starts only a call with an explicit allow, and decision/reason pairs are checked in the domain, the mapper and the migration.
- Migration 0007 adds `policy_decision` and `policy_reason` to `tool_executions` (additive, NULL for older rows and for calls refused before policy ran). Reason codes only are stored.
- memory.remember: a direct user statement does not skip approval (the engine cannot see the user message, and a silent route would undo the review idea); the existence oracle (`already_exists`, `rejected_before`) is closed while the tool cannot run, and P5-02/P5-03 must return one fixed text for both outcomes.

# Related Concepts
- [Controlled note creation (P4-06)](controlled-note-creation.md)
- [Tool execution pipeline](../architecture/tool-execution-pipeline.md)
