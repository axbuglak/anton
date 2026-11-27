# ADR-0003: Sanitize the final log line

- Status: Accepted
- Date: 2026-11-27

## Context

P0-02 redacted secrets with pino `redact` paths. The Phase 0 security review attacked it with hostile input and found three leaks:

1. A secret inside a thrown error's message was written to the log, because path redaction sees key names, not text.
2. A secret nested four levels deep was written in clear. The path list covered three levels, and that limit was documented but still a leak.
3. Keys in other casings (`Authorization`, `API_KEY`, `Api-Key`) were written in clear. pino paths are case-sensitive.

The first replacement, a `formatters.log` sanitizer, was wrong. pino runs `formatters.log` before serializers, so it received Fastify's raw request and reply objects (class instances with sockets and bodies), walked them, and emptied the `req` and `res` fields. This was found by checking the log output, then confirmed in pino's source (`lib/tools.js`).

## Decision

- Sanitize the finished JSON line in `hooks.streamWrite`: parse it, run a pure `sanitizeLogFields`, and write it back. The sanitizer then sees exactly what would be written, as plain JSON, and does not depend on pino's internal ordering.
- Keys are matched ignoring case, dashes and underscores, at any depth up to 8 levels. A subtree past the limit becomes `[TRUNCATED]`, never the original. Circular references, long strings (2000 characters) and long arrays (50 items) are cut.
- Known secret values, currently the gateway key from config, are masked wherever they appear inside any string: messages, errors, stacks, URLs.
- If a line cannot be parsed, it is replaced by a fixed error line and never written as is.
- Pino `redact` paths are removed. One mechanism is easier to reason about than two.

## Alternatives

- **Keep path redaction and add paths:** cannot match any casing or any depth, and cannot see inside strings.
- **`formatters.log`:** runs before serializers and sees raw framework objects. Tried and rejected.
- **Custom serializers for each raw type:** each new type needs its own, and a missed one leaks.
- **A logging library with built-in scrubbing:** a new dependency for a problem the pure function solves and tests.

## Consequences

- One JSON parse and stringify per log line. This is negligible for a single-user server and should be measured if log volume ever matters.
- Value masking only knows the secrets passed to the logger. Today that is the gateway key. A secret that is not a known value and sits under a non-sensitive key is not caught. Each new credential (Brave key, Telegram token, integration secrets) must be added to `secretValues` in `main.ts` when its config exists.
- Query strings show up in logged URLs. A secret in a query parameter is only masked if its key is sensitive (`apiKey`) or its value is a known secret. Prefer headers for credentials.
- The sanitizer must stay pure and tested. Every new sensitive field name goes in `SENSITIVE_KEY_NAMES`.
