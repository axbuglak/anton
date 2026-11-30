---
type: Fact
title: IBM gateway (first model route)
description: Claude Sonnet is reached through an IBM gateway; only the base URL and auth are known so far.
tags: [gateway, ibm, claude]
generated: { by: agent/mcp, at: "2026-11-30T22:29:50Z" }
status: draft
---

Known from the user (2026-11-26):
- Base URL: https://api.servicesessentials.ibm.com/
- Auth: static API key, bearer scheme (Authorization: Bearer key). No token refresh.
- The key lives only in IBM_GATEWAY_API_KEY in a local .env and must never appear in chat, files, logs or shell history.

## Unknown, to be probed and never guessed
Protocol family (OpenAI-style or Anthropic Messages-style or proprietary), endpoint paths, Sonnet model ID, streaming format, tool-call format, structured output and image support, rate limits, error body, usage fields, retention policy.

## Probe tooling (prepared, not yet run)
`infrastructure/scripts/probe-gateway.mjs` with its modules and tests in `infrastructure/scripts/probe-gateway/`, guide in `docs/gateway-probe.md`. The user runs `node --env-file=.env infrastructure/scripts/probe-gateway.mjs` from their own shell. The probe discovers a model list, tries OpenAI-style and Anthropic-style text paths, then tests streaming, tools, structured output, image input and error formats for each style that answers. Output is redacted and written to the gitignored `storage/gateway-probe/`. It never guesses a model ID.

## Next step
The user runs the probe and shares the reviewed `summary.md`. Then: sanitized fixtures, ADR-0007 naming the adapter family, then the adapter (P1-04).
