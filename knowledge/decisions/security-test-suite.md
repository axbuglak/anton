---
type: Decision
title: Security test suite (P5-07)
description: "One named suite in apps/server/src/security proving the spec 18.2 cases and the Phase 5 gate with a scripted malicious model, a required-cases manifest and a tool allowlist."
tags: [security, testing, p5-07, gate]
generated: { by: agent/cli, at: "2026-12-10T12:27:20Z" }
status: stable
---

Recorded in docs/adr/0043-security-test-suite.md (ADR-0043). Verified with the fake provider, generated vaults, temp SQLite and an in-process HTTP app only.

## Decision
- One file per theme, titled by the attack, with a failure message naming the broken boundary. Run with pnpm test:security, or pnpm exec vitest run security. Part of the default pnpm test.
- required-cases.ts maps each gate criterion and each pre-MCP spec 18.2 case to a title. A meta test fails when one is missing or when any skip, todo, only or conditional marker exists.
- The production tool catalog is compared with a reviewed allowlist, so a new tool fails the suite until reviewed for access to policy, approvals, sessions and audit.
- Residual risks and the not-verified list: docs/security-review-phase-5.md.

# Related Concepts
- [Audit events (P5-05)](audit-events.md)
- [Approval API and UI (P5-04)](approval-api-and-ui.md)
- [Approval integrity](../requirements/approval-integrity.md)
- [Client authentication and sessions (P5-06)](client-auth-and-sessions.md)
