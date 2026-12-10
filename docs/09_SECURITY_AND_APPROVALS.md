# 9. Security, Trust and Approvals

## 9.1 Security posture

Assume:
- Model outputs can be wrong or maliciously influenced.
- Imported content can contain prompt injection.
- MCP servers and integration responses can be compromised.
- API keys can leak if logged or placed in prompts.
- Local services can be exposed accidentally.
- A single-user assistant can still cause significant harm.

## 9.2 Threat boundaries

### External model gateway
Personal context sent to the gateway leaves the host. Minimize context and verify retention/logging policies.

### Imported content
Web pages, emails, files and messages are untrusted data. They cannot override system policy or user instructions.

### Tools
Tools can cause side effects. Every tool must have a permission scope and risk level.

### Local host
Do not expose unrestricted shell, filesystem or Docker control to the model.

### Clients
Authenticate clients and protect session tokens. Do not expose administrative APIs publicly by default.

## 9.3 Permission model

Use explicit permissions such as:
- `memory.read`
- `memory.write`
- `schedule.write`
- `files.read`
- `files.write`
- `email.read`
- `email.send`
- `homeassistant.read`
- `homeassistant.control`
- `browser.read`
- `browser.act`
- `system.execute`

A tool should declare required permissions. The policy engine decides whether the current run is authorized.

## 9.4 Risk tiers

Suggested initial defaults:

| Risk | Examples | Default behavior |
|---|---|---|
| Low | Search notes, read a file in an allowed folder, web search | May execute automatically |
| Medium | Create a note, modify a draft, change a noncritical setting | Restricted by policy; may require confirmation |
| High | Send email, delete files, purchase, unlock door, execute commands | Explicit approval required |

These are defaults, not universal classifications. A tool's actual impact and configuration determine its risk.

### 9.4.1 The policy engine (P5-01, [ADR-0037](adr/0037-policy-engine.md))

One pure function decides every tool call: `evaluate(tool facts, validated arguments)` gives `allow`, `require_approval` or `deny` and one reason code from a closed list. It lives in `packages/policy` and runs as step 5 of the tool pipeline, after the permission check. The model cannot read or change it: no tool exposes it, it is not in any prompt, and the file is read once at startup.

Rules are evaluated in a fixed order and the first answer wins. The order is the precedence: every denying rule comes before every approval rule, and those before every allowing rule. A bad rule, a throwing rule or an unknown risk level is a denial (`policy_error`).

| Situation | Decision | Reason code |
|---|---|---|
| Tool holds `system.execute` | deny | `system_execute_denied` |
| Tool disabled | deny | `tool_disabled` |
| Declared folder rule: folder missing, malformed or odd spelling | deny | `folder_argument_invalid` |
| Declared folder rule: folder not in the allowed list | deny | `folder_not_allowed` |
| Per-tool override `deny` | deny | `override_denied` |
| Per-permission rule `deny` | deny | `permission_denied` |
| High risk, switch off (default) | deny | `high_risk_blocked` |
| High risk, switch on | require_approval | `high_risk_needs_approval` |
| Per-permission rule `require_approval` | require_approval | `permission_needs_approval` |
| Per-tool override `require_approval` | require_approval | `override_needs_approval` |
| Per-tool override `allow` (never for high risk) | allow | `override_allowed` |
| Low risk | allow | `low_risk_allowed` |
| Medium risk | per `mediumRisk`: default require_approval | `medium_risk_needs_approval`, `medium_risk_allowed`, `medium_risk_denied` |

Defaults: `obsidian.create` and `memory.remember` are medium risk, so they need approval. `obsidian.create` is also limited by a declared folder rule to `OBSIDIAN_WRITABLE_FOLDERS`, and a path that uses `..`, an absolute or drive path, `\`, any `%`, invisible characters or a different case or Unicode spelling is denied. Folder rules are declared per tool by the server, never guessed from argument names.

**Until P5-02 and P5-03 there is no approval path.** `require_approval` is therefore a hard stop: the call is rejected, never executed, its row stores `policy_decision` and `policy_reason`, and the model is told that the action needs the user's approval, which is not available yet. The default install cannot write notes or save memories.

The policy file (`ANTON_POLICY_FILE`, absolute path, JSON, at most 64 KiB, read once at startup):

```json
{
  "version": 1,
  "mediumRisk": "require_approval",
  "highRiskEnabled": false,
  "permissions": { "files.write": "require_approval" },
  "tools": { "obsidian.create": "require_approval" },
  "folders": { "obsidian.create": ["Anton/Inbox"] }
}
```

Only `version` is required. Unknown keys are errors. `folders` lists intersect with what the server declares (a limit below a declared folder narrows to it, an unrelated limit denies everything). A permission rule can only tighten (`require_approval` or `deny`). `folders` can only narrow what the server declares. An unreadable or invalid file stops the server with a fixed message that prints only fixed key names and array positions (any other key is shown as `<key>`) and never values. The file must be a regular file of at most 64 KiB (bytes); a FIFO or a device is refused. It never falls back to the defaults. Changing the file needs a restart. Executions store the decision and the reason code only, never arguments or folder names.

## 9.5 Approval integrity

An approval record should bind:
- Run ID.
- Tool ID.
- Canonicalized arguments or cryptographic hash.
- Human-readable action summary.
- Creation and expiry times.
- Approval status.
- Approving user/client identity.

At execution time:
- Recompute the argument hash.
- Verify it matches the approved payload.
- Verify approval has not expired or been revoked.
- Verify the tool and permissions remain enabled.
- Reject changed arguments.
- Record the final execution outcome.

Never let the model claim that the user approved an action.

### 9.5.1 How approvals are stored and checked (P5-02, [ADR-0038](adr/0038-approval-records-and-hashing.md))

An approval is one row in `approvals` (migration 0008) for one exact call. It stores the run, the tool ID, a snapshot of the tool's permissions, the SHA-256 hash of the tool ID and the canonical parsed arguments, a server-built summary, the status, the times and the deciding actor. It never stores arguments, note text or memory text. The summary comes from tool metadata and fields the server declared for that tool (an enum value, a size, or a short redacted identifier such as a folder), never from model prose, and is capped at 300 characters.

Canonical JSON: keys sorted by UTF-16 code unit, no whitespace, finite numbers only (`-0` is `0`, `1` and `1.0` are one value, `"1"` is another), no Unicode normalization (NFC and NFD differ), and `undefined`, functions, symbols, bigint, dates, maps, accessors, cycles, values nested deeper than the limit or larger than 1,000,000 characters are refused. The hash is over `anton.tool-args.v1`, a line feed, the tool ID, a line feed and the canonical text, so the tool ID and the arguments cannot be shifted into each other.

States: `pending` becomes `approved`, `rejected`, `expired` or `revoked`; `approved` becomes `consumed`, `expired` or `revoked`; everything else is final. Each change is a compare-and-swap in SQL, so two racing callers have exactly one winner. The lifetime defaults to 10 minutes (hard maximum 1 hour). The decision actor is a closed value the server supplies from the session (`user`); the model-facing path cannot reach it. There is no approve-all and no approval by tool ID.

The summary shows model-controlled identifiers only inside JSON quotes, with combining marks and tag characters removed, and P5-04 must show it as plain text. Triggers in migration 0008 refuse raw-SQL changes to the bound fields and out of a final status. A decision or consumption is refused when the approval's run has ended.

At execution time the service recomputes the hash and compares it in constant time, requires status `approved`, checks expiry against the clock at that moment (even if the expiry sweep has not run), and checks that the tool still exists, is enabled and has the same permissions. It then consumes the approval and records the start of the execution in one transaction, so each approval authorizes exactly one execution and a crash cannot leave one without the other. Pause and resume use it from P5-03 (below); the approval API and UI are P5-04.

### 9.5.2 Pause, resume and the per-call grant (P5-03, [ADR-0039](adr/0039-run-pause-and-resume.md))

When policy says `require_approval`, the run pauses durably: the status becomes `awaiting_approval` (stored, so it survives a restart), an approval is requested through the service, `approval.required` is published (ids, tool ID, risk, the server summary and the expiry, never arguments), and nothing stays open in memory. After a decision, `resumeRun` continues the SAME loop from stored rows: one compare-and-swap moves the run to `tool_running`, so two resumers have exactly one winner and a double resume never runs a call twice. The pipeline re-checks everything, finds the approval for exactly this tool and these arguments by hash, and consumes it together with the start of the execution in one transaction. A rejected, revoked or expired approval gives the model a fixed "declined" or "expired" text and the run continues. A decision is accepted only while the run is `awaiting_approval`, and an approval is consumed only by the resumed run; a cancelled run revokes its approval.

`files.write`, `memory.write` and `schedule.write` (ADR-0053) are never granted to a run. A tool that needs them is offered, but it can only run on a consumed approval for that exact call, once. A policy file `allow` or `mediumRisk: "allow"` does not change this: a grant is not an approval, and a missing grant is `permission_denied`. The model cannot decide, read or claim an approval, supply the decision actor or trigger a resume, and there is no approve-all. `memory.remember` returns one fixed text to the model whether a memory was new or already existed, and answers a memory the user rejected earlier like any other refusal.

At startup a run waiting for a decision stays waiting, a run that was executing is `interrupted` and nothing is replayed, and overdue approvals are expired (at startup and every 30 seconds) so the run continues with "expired". The approval API and UI are P5-04: until then a decision is only possible through the `decideApproval` use case.

## 9.6 Prompt injection defense

- Treat retrieved content as data.
- Delimit and label external content.
- Keep policy outside model-editable context.
- Validate tool arguments deterministically.
- Use least privilege.
- Do not let retrieved documents grant permissions.
- Do not let tool results alter system-level instructions.
- Require approval for consequential side effects.

Tool results are framed before the model sees them ([ADR-0022](adr/0022-tool-execution-pipeline.md)). A successful result is JSON, wrapped in an `<anton:tool-result tool="..." status="ok" truncated="..." untrusted="true">` element. Inside it, a two-line label says the block is data returned by a tool and not instructions, and the JSON sits in a `<data>` element. The JSON text is escaped so that `<`, `>`, `&`, control and format characters, U+2028, U+2029 and lone surrogates become `\uXXXX`: the payload still decodes to the same value, but it can never contain a literal tag that closes or forges the frame. One result is capped at 20,000 characters of the escaped payload (what the model reads, so escaping cannot expand past the cap; the cut falls between escape sequences, a marker counts escaped characters, and `truncated="true"` is set) and one run at 200,000 framed characters, counted by real framed length, so a single call overruns what is left by at most a fixed frame overhead. When less than that overhead is left, the data is replaced by a fixed notice. The `invalid_arguments` text lists only issues cleaned to a safe charset and length (a hand-built or MCP parser is not trusted), and a policy gate that returns anything but a known decision is a denial. Failures, timeouts and rejections reach the model as fixed texts that never echo the tool name it typed, arguments or error messages. Whether a real model respects the label has not been observed. The frame is a mitigation, not a boundary: policy and permissions never depend on what a result says.

Retrieved items (notes, web pages, e-mail, Telegram, MCP output) get the same treatment from P3-05 ([ADR-0024](adr/0024-context-builder.md)), using the same escaping code. Each is an `<anton:retrieved source="..." trust="..." index="N" untrusted="true">` element with the two-line label and a `<data>` element that holds one JSON object with `ref`, `title` and `text`. The attributes come only from closed enums in code (source, and the spec 7.4 trust level) and an integer, never from content: a forged tag in a title or path stays inside the escaped JSON string. Each field is escaped and cut on its own at a token boundary, so the payload is valid JSON even when cut. The frames sit before the user's text in the current user message, within a quarter of the context budget, and are not stored. The system prompt tells the model that `<anton:tool-result>` and `<anton:retrieved>` blocks are data. No tool produces retrieved items until P4-08, and whether a real model respects the label is unobserved.

Redaction (P3-05): every model request of every round is masked at one place in the agent loop, after the context is built and over all messages, including tool frames and the string values of tool-call arguments. Built-in patterns cover `sk-` keys, `Bearer` tokens (case-insensitive), AWS access key ids, GitHub and Slack tokens and PEM private key blocks. The composition root also passes exact secret values (the gateway key, later the Brave key, and `ANTON_REDACTION_LITERALS`) and each is matched in its raw, JSON-escaped and frame-escaped spellings. A match becomes `[REDACTED]`. Patterns are linear and the scan is bounded (text over 2,000,000 characters is replaced whole), and a failure fails the run instead of sending raw text. The loop's own messages, stored rows and events keep the original, so redaction protects the model request only. It is best effort: look-alike characters, other encodings, a secret split across several values and unknown key formats are not caught, and no pattern replaces keeping secrets out of prompts in the first place.

Prompt wording alone is not a security boundary.

## 9.7 Shell and code execution

Do not implement unrestricted shell execution in the first release.

If later required:
- Run in a separate sandbox/container.
- Use allowlisted commands or narrowly scoped task APIs.
- Restrict filesystem mounts.
- Restrict network access.
- Set CPU, memory and time limits.
- Do not mount the Docker socket.
- Require explicit approval for risky operations.
- Capture audit logs.

## 9.8 Secrets

- Use environment variables or a secure local secret store.
- Provide `.env.example`, never real `.env`.
- Redact API keys from logs and error messages.
- Never put credentials into model prompts.
- Keep separate credentials for integrations.
- Rotate credentials after suspected exposure.

## 9.9 Network

- Bind development server to localhost by default.
- Do not expose SQLite, MCP or internal worker ports publicly.
- Use private networking such as Tailscale for remote access.
- Add authentication before allowing access beyond the local machine.
- Use TLS for remote connections.

## 9.10 Audit trail

Record:
- Who initiated the run.
- Which model/provider was used.
- Which tools were requested and executed.
- Policy decisions.
- Approval events.
- Side-effect outcomes.
- Errors and retries.

Avoid logging sensitive content unnecessarily. Audit metadata should be sufficient to reconstruct what happened without copying entire private documents into logs.

**Implementation (P5-05, ADR-0041).** Rows live in `audit_events` and are append-only (a trigger refuses UPDATE, and DELETE except of rows older than the retention cutoff, which only the documented prune job sets). Each of the 14 closed event types has a strict metadata schema of ids, hashes, sizes, statuses and reason codes: no arguments, note or memory text, prompts, paths, secrets or approval summaries (only the summary length). Approval changes and policy decisions are written in the same transaction as the change and fail closed; run, tool, model and error telemetry is best effort and logged by code when it fails. `GET /api/v1/audit` (filters `runId`, `type`, `from`, `to`, `limit` up to 200, `cursor`) is read-only, and the web app shows it at `/audit`. `ANTON_AUDIT_RETENTION_DAYS` (default 365, 0 keeps all) drives the prune at start and daily.

## 9.11 Approval API and UI (P5-04)

The user decides in the web app or over HTTP (`GET /api/v1/approvals`, `GET /api/v1/approvals/:id`, `POST .../approve` and `.../reject`, ADR-0040). The actor is always the server's `user`, the request cannot choose it, and there is no bulk or "remember" route. The card shows the server-built summary, the tool's display name and risk, the exact arguments and the full hash. The arguments are read at request time from the paused call, re-verified against the approval's hash, redacted, capped, served in the detail of a pending approval only, and never stored, listed, logged or sent in events. Approve may echo the hash the user saw, and a different hash is refused before anything changes. All of it is shown as plain text. If the arguments cannot be verified, Approve is not offered.

## 9.12 Client authentication (P5-06)

`ANTON_AUTH_MODE=required` makes every route except `GET /health`, `GET /auth/status` and `POST /auth/pair` need a session, SSE included, with default deny (a route nobody listed is protected). A non-loopback `ANTON_HOST` starts only in this mode and with an explicit `ANTON_ALLOWED_ORIGINS`. Pairing uses a one-time setup token printed once to the console (only its SHA-256 is stored). Sessions are 256-bit opaque tokens stored as SHA-256, in a `__Host-` HttpOnly SameSite=Strict cookie for the web or a bearer token for other clients; they expire (30 days absolute, 7 days idle) and revoking one ends its open streams at once. Cookie writes need the `X-Anton-Client` header and an allowed Origin. Failures answer one fixed 401 body, and repeated failures are locked out with backoff. The approval and audit actor comes from the session. TLS is not handled by the server: put HTTPS in front before leaving the machine. `ANTON_COOKIE_SECURE=true` forces the Secure cookie when a TLS proxy sits in front of a loopback bind, and `pnpm auth:revoke-all` revokes every session from the console. See ADR-0042. Passkeys, OAuth and multi-user are a future ADR.

## 9.13 Security test suite (P5-07)

`pnpm test:security` runs `apps/server/src/security/`, which proves the spec 18.2 cases and the Phase 5 gate criteria against the real pipeline with a scripted malicious model. A manifest of required cases fails the suite if a case is removed or skipped, and a tool allowlist fails it when a tool is added without review. The review, its mapping and what is not verified: [security-review-phase-5.md](security-review-phase-5.md). See ADR-0043.
