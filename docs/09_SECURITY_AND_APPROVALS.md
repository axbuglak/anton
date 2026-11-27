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

