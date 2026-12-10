---
type: Decision
title: Client authentication and sessions (P5-06)
description: "ANTON_AUTH_MODE localhost-dev or required; a non-loopback bind needs required plus an explicit origin allowlist; one-time setup token pairing, hashed 256-bit sessions, default-deny hook, CSRF header plus Origin, lockout limiter, migration 0010 (ADR-0042)."
tags: [auth, sessions, csrf, security, p5-06, adr-0042]
generated: { by: agent/p5-06, at: "2026-12-10T11:34:28Z" }
status: stable
---

Decision record: docs/adr/0042-client-auth-and-sessions.md. Single user. Default-deny hook with a route-enumeration test. Sessions stored as SHA-256 of 256-bit tokens, `__Host-` HttpOnly SameSite=Strict cookie or bearer. Cookie writes need X-Anton-Client and an allowed Origin. Pairing token is shown once on the console and recovers only when no session is active. Migration 0010 rebuilds audit_events for auth event types. Related: [[decisions/audit-events]], [[decisions/approval-api-and-ui]]. Future: passkeys, OAuth, multi-user as a separate ADR.

# Related Concepts
- [Audit events (P5-05)](audit-events.md)
- [Approval API and UI (P5-04)](approval-api-and-ui.md)
- [Policy engine and approval hard stop (P5-01)](policy-engine.md)
- [Approval integrity](../requirements/approval-integrity.md)
