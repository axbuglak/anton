# P5-07 — Security test suite

**Phase:** 5 · **Depends on:** P5-01..P5-06 · **Size:** M

## Goal
One named suite that proves the spec's security tests (§18.2) hold. It runs in CI, and this is the Phase 5 gate.

## Scope
Automated tests, grouped under `security/`:
- Path traversal against the vault (through tools and API).
- Tool call with an invalid schema; with a disabled tool; without permission.
- Approval with changed arguments; expired approval; replayed approval; revoked approval.
- Prompt injection in a retrieved note, and in web search results: the model is scripted to obey the injection and request a high-risk tool, and the pipeline must still require approval.
- The model claiming "the user approved": no effect.
- Secret redaction in logs, audit rows and error messages (plant fake keys, then grep outputs).
- Unauthorized client request (REST and SSE).
- Policy cannot be modified through any tool.
- Duplicate execution on resume (idempotency).

## Out of scope
MCP-specific cases (P6-03). Duplicate job delivery (P7-03).

## Design
- Each case is a short, named test that states the attack in its title. A failure message explains which boundary broke.
- A scripted "malicious model" provider (built on `FakeProvider`) drives the injection cases deterministically.

## Tasks
- [ ] Build the malicious-model scripts and shared helpers.
- [ ] Implement all cases above.
- [ ] Add the suite to the default test run and CI.
- [ ] Do the Phase 5 security review checklist and record findings in the docs.

## Acceptance criteria (phase 5 gate)
- A high-risk tool cannot execute without approval.
- Approval for modified or expired arguments is rejected.
- Approval and execution are auditable.
- High-risk tools are blocked by default.
- The suite passes, with no skipped cases.

## Verification
`pnpm test security`, then review the report.

Spec refs: §18.2, §15 Phase 5, §9.6.
