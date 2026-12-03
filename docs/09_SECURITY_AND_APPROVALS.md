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


---

