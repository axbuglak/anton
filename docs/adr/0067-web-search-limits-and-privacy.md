# ADR-0067: Web search limits, privacy and failure behaviour

- Status: Accepted
- Date: 2026-12-10

## Context

Web search sends the model's query to a third party and returns untrusted text. ADR-0066 fixes the structure; this records the numbers and privacy rules so they can be changed in one place.

## Decision

- Query privacy, stated accurately: the query is sent to Brave in the request URL (a third party sees it). Anton logs a 16-character prefix of its SHA-256 only, and `tool_executions` and audit rows hold hashes and sizes only (ADR-0022, ADR-0041). The query is still stored in the assistant message row as part of the model's tool-call arguments (needed to replay the exchange), and the message DTOs return it in `argumentsPreview`, redacted and capped (ADR-0027, P3-08). The result is stored in the tool message and previewed the same way. So "hash only" holds for logs, `tool_executions` and audit, not for the conversation.
- Limits: query 300 characters, 1 to 10 results (default 5), title 200, snippet 500, URL 500, response body 1 MB, provider timeout 8 s, tool timeout 10 s, 20 calls per minute per process (a fixed message `local_rate_limited`, no provider call). The sliding window is in memory and resets on restart, which is acceptable for a single-user server.
- Failures are normal tool results with fixed messages, so the model can tell the user. A rejected key (`auth_failed`) never reveals the key or the provider body.
- Disabled by default: no key, no tool, no grant (`browser.read` is granted only when the tool is registered).
- Out of scope: caching results, storing results, `web.fetch`, other providers.

- Rendering: sanitized snippets can decode to text that looks like markup (for example `&lt;b&gt;` becomes `<b>`). Every consumer must render them as plain text, never as HTML or Markdown.
- A future `web.fetch` needs an SSRF guard before it exists: block private, loopback and link-local addresses, re-validate every redirect, and pin the resolved IP for the request.

## Alternatives

- Persistent rate limit in SQLite: rejected, needs a migration for little gain.
- Logging the query when debugging: rejected, queries are personal data.

## Consequences

- A burst above 20 searches in a minute is refused locally even if the provider plan allows more; change the constant if the plan needs it.
- The monthly quota is not tracked: a 429 surfaces as `rate_limited`.
