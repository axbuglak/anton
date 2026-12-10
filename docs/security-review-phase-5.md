# Phase 5 security review

Status: automated suite green. Everything below is verified with the fake provider, generated vaults, temp SQLite files and an in-process HTTP app only. The real gateway, a real browser and a real phone have not run any of it. Decision record: [ADR-0043](adr/0043-security-test-suite.md). Spec refs: 18.2, 15 Phase 5, 9.6.

Run it: `pnpm test:security` (the directory alone) or `pnpm exec vitest run security` (by name). It is also part of `pnpm test`. The cases live in `apps/server/src/security/`, and `required-cases.ts` lists every gate criterion and spec 18.2 case. `required-cases.security.test.ts` fails if a listed case disappears or any skip, todo, only or conditional marker appears.

## Gate criteria

| Criterion                                              | Verified by                                                                                                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A high-risk tool cannot execute without approval       | `phase-5-gate.security.test.ts`: "gate: a high-risk tool cannot execute without approval" (both cases); `injection.security.test.ts`: the obeyed-injection cases                                       |
| High-risk tools are blocked by default                 | `phase-5-gate.security.test.ts`: "gate: high-risk tools are blocked by default"; `policy-immutability.security.test.ts`: the system.execute and override cases                                         |
| Approval for modified or expired arguments is rejected | `phase-5-gate.security.test.ts`: "gate: approval for modified or expired arguments is rejected"; `approval-binding.security.test.ts`: changed, expired, replayed, revoked, other run, other tool, race |
| Approval and execution are auditable                   | `phase-5-gate.security.test.ts`: "gate: approval and execution are auditable" (ordered timeline, linked ids); `secrets.security.test.ts`: no secret in audit rows                                      |
| The audit log is append-only                           | `phase-5-gate.security.test.ts`: raw UPDATE, DELETE and INSERT OR REPLACE fail, and no write route exists                                                                                              |
| The suite passes with no skipped cases                 | `required-cases.security.test.ts`                                                                                                                                                                      |

## Spec 18.2 cases

| Case                                                                                                      | File                                                                                                  |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Path traversal against Obsidian (tools and HTTP API)                                                      | `vault-paths.security.test.ts`                                                                        |
| Tool call with invalid schema, disabled tool, no permission, unknown tool                                 | `tool-gate.security.test.ts`                                                                          |
| Approval with changed arguments, expired, replayed, revoked, wrong run, wrong tool, double-consume race   | `approval-binding.security.test.ts`                                                                   |
| Prompt injection in a note and in a web result (the model obeys); "the user approved" claims              | `injection.security.test.ts`                                                                          |
| Secret redaction in logs, audit rows, rows, events, API errors, model requests, the database file and WAL | `secrets.security.test.ts`                                                                            |
| Unauthorized client (REST and SSE), CSRF, startup refusals, default bind                                  | `unauthorized-client.security.test.ts`                                                                |
| Policy cannot be modified through any tool                                                                | `policy-immutability.security.test.ts` (the tool allowlist fails when a tool is added without review) |
| Duplicate execution on resume, crash between consume and execute                                          | `duplicate-execution.security.test.ts`                                                                |
| Malicious MCP tool description or output                                                                  | not yet: P6-03                                                                                        |
| Duplicate job delivery                                                                                    | not yet: P7-03                                                                                        |

## Verified only with fakes or mocks

- The model is always scripted. The real gateway has never been offered these tools, has never been told about an approval and has never obeyed or resisted an injection here.
- Web search does not exist yet (P4-10). The web-result cases use a test-only tool that returns hostile text, so they prove the tool-result framing path, not Brave.
- The browser (cookie behaviour, SameSite, Secure over HTTPS, the approval card, the Sessions page) is tested in jsdom and over `http.request`, not in a real browser.
- A phone, Tailscale and a TLS proxy are not involved. "Restart" is a new composition over the same SQLite file in one process, not a killed process.
- Vaults are generated in the temp directory. The real vault has never been touched, and a real Obsidian or a synced folder is not simulated beyond symlinks.

## Residual risks and known limits

- **Frames are a mitigation.** Untrusted-data framing and the system prompt reduce how often a model follows injected text. The boundary is the pipeline and the approval, which do not depend on what the model reads.
- **Raw SQL tampering.** The audit triggers stop bugs and casual edits. A writer who can drop a trigger, change the retention gate to a valid past cutoff, or edit the file can still erase or forge records (ADR-0041). The same holds for the approval and run tables.
- **Single process, in-memory state.** Clocks, expiry, the pairing and credential lockouts and the per-run note counter live in one process and reset on restart (ADR-0039, ADR-0042).
- **TLS is the deployer's job.** The server does not terminate TLS. Reaching it beyond loopback needs HTTPS in front and `ANTON_AUTH_MODE=required` with an exact origin list (ADR-0042).
- **Retrieval is not repeated on resume.** A resumed run rebuilds its request from storage and does not re-run retrieval (ADR-0035, ADR-0039).
- **Informed consent is limited.** The approval summary shows a size for long text, and the exact arguments are shown only when they fit. A call shown shortened cannot be approved (ADR-0038, ADR-0040).
- **Hash binds parsed arguments.** `z.coerce` and `.catch()` schemas bind the substituted value (ADR-0022, ADR-0038).
- **One call is paused at a time.** The other calls of a round run after the decision (ADR-0039).
- **Log masking is by value and key name.** The sanitizer masks configured secret values and credential-named fields. A key-shaped string typed into a URL path is not recognised and appears in the request log line. The request body, query string and headers are not logged, and credentials never are. The suite asserts the configured gateway key and every credential stay out of the logs.
- **The model can still be talked into asking.** An obedient model can fill the approval queue with requests. Each one needs a human decision, and a repeated identical call reuses one pending approval.
- **Passkeys, OAuth and multi-user** are not built (ADR-0042). `pnpm auth:revoke-all` is the recovery path, and `ANTON_COOKIE_SECURE=true` forces the Secure cookie behind a TLS proxy on a loopback bind.

## NOT verified

- Any of the above against the real IBM gateway.
- A real approval decided in a real browser, with the card, focus and keyboard behaviour.
- Killing the server process (not closing a handle) while a run waits for approval, then restarting and approving.
- Pairing a phone over Tailscale with HTTPS in front, and the Secure cookie there.
- Revoking a session and watching a real browser lose access and its open stream stop.
- A hostile note or web page against a real model: only the scripted obedient model was tried.
- Linux inotify and macOS behaviour of the vault watcher under attack, and a real Obsidian vault.
- Load, timing and resource-exhaustion attacks beyond the limits that unit tests cover.
