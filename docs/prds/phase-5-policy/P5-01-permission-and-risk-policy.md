# P5-01 — Permission model and risk policy

**Phase:** 5 · **Depends on:** P3-03, P4-06 · **Size:** M

## Goal
Replace the stub `PolicyGate` with a real, deterministic policy engine that lives outside model-editable context.

## Scope
- `packages/policy`: permission names (spec §9.3), risk tiers, and a `PolicyEngine.evaluate(toolMeta, args, runContext)` returning `allow`, `require_approval` or `deny`, with a reason code.
- Policy config in a file or the DB, editable only by the user (never by the model): per-permission default, per-tool overrides, folder rules for file tools, and a global "high risk is blocked unless enabled" switch.
- Defaults from spec §9.4: low risk is allowed, medium is allowed or confirmed per policy, high requires approval, and any tool with `system.execute` is denied.
- Apply the policy to existing tools: `obsidian.create` and `memory.remember` require approval by default.
- Plug into the P3-03 pipeline as a chain step. Add the `policy_decision` field to execution records.

## Out of scope
Approval records and UI (P5-02+). Role-based multi-user policy.

## Design
- **Chain of Responsibility** rules evaluated in order. The first non-continue result wins, and deny beats approve beats allow.
- The engine is a pure function over (metadata, args, config), so it is exhaustively unit-testable.
- Argument-aware rules are allowed (e.g. a write path outside the allowlist yields deny), but the engine never calls the model.

## Tasks
- [ ] Policy types, config schema, engine and rules.
- [ ] Table-driven tests: every risk and permission combination, per-tool override, disabled integration, high-risk default block.
- [ ] Wire into the pipeline; the P3 tests are updated, not weakened.
- [ ] Document the model in `docs/09_SECURITY_AND_APPROVALS.md`.

## Acceptance criteria
- A high-risk tool cannot run without an approval path.
- The model cannot read or change policy through any tool.
- Every decision records its reason code.

## Verification
Unit tests, plus a manual run where the model asks to create a note and the pipeline returns `require_approval` (the UI comes in P5-04).

Spec refs: §9.3, §9.4, §6.5 steps 4–6, FR-004.

## Inherited from P4-06
`obsidian.create` (risk `medium`, permission `files.write`, ADR-0033) is built but cannot run: the P3-03 stub denies medium risk and the server does not grant `files.write`. This PRD must (1) make the engine return `require_approval` for it by default, restricted to the configured `OBSIDIAN_WRITABLE_FOLDERS` (an argument-aware deny for any other folder), (2) grant `files.write` per approved call only, never in a blanket grant, (3) replace the test-only allow gate in `apps/server/src/tools/obsidian-create.integration.test.ts` with the real engine plus an approved record, and (4) keep a test that the default install still cannot write.

## Inherited from P4-07
`memory.remember` (risk `medium`, permission `memory.write`, ADR-0034) is built but cannot run: the P3-03 stub denies medium risk and the server does not grant `memory.write`. This PRD must (1) make the engine return `require_approval` for it by default, bound to the exact tool and canonical argument hash (the approval summary must show the memory text and whether the application would confirm it or queue it), (2) grant `memory.write` per approved call only, never in a blanket grant, (3) replace the test-only allow gate in `apps/server/src/tools/memory-tools.integration.test.ts` with the real engine plus an approved record, and (4) keep a test that the default install still cannot save a memory through the model. Also re-check the existence oracle: the `already_exists` and `rejected_before` results tell the model whether an arbitrary string is already stored. Decide whether a direct user statement (the application-verified case, which is already `confirmed` and reversible) may be allowed without approval while a model inference needs it.
