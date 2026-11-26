---
type: Requirement
title: Security invariants
description: Rules that must never be broken in any change.
tags: [security, invariants]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

- Never commit secrets, real keys, personal data or a real vault. .env.example holds placeholders only. Never print or log keys or put them in prompts.
- The model proposes and the application decides. Model output is untrusted. The model cannot grant permissions, change policy, or claim an approval.
- High-risk tools are blocked by default. There is no unrestricted shell, filesystem or Docker access and no execution of model-generated code in the core process.
- Bind to localhost by default; require auth and TLS before remote access.
- Do not log full prompts, note bodies, email text or credentials. Audit rows hold IDs, hashes and statuses only.
- Clients never call the model gateway and hold no credentials.
- Prompt wording is not a security boundary; enforce in code and test it.

# Related Concepts
- [Approval integrity](approval-integrity.md): approval rules are a core invariant
- [Untrusted content handling](untrusted-content-handling.md): untrusted content rules are a core invariant
