---
type: Fact
title: IBM gateway (first model route)
description: Claude Sonnet is reached through an IBM gateway; only the base URL and auth are known so far.
tags: [gateway, ibm, claude]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:22Z" }
status: draft
---

Known from the user (2026-11-26):
- Base URL: https://api.servicesessentials.ibm.com/
- Auth: static API key, bearer scheme (Authorization: Bearer key). No token refresh.
- The key lives only in IBM_GATEWAY_API_KEY in a local .env and must never appear in chat, files, logs or shell history.

## Unknown, to be probed and never guessed
Protocol family (OpenAI-style or Anthropic Messages-style or proprietary), endpoint paths, Sonnet model ID, streaming format, tool-call format, structured output and image support, rate limits, error body, usage fields, retention policy.

## Next step
PRD P1-03: probe from the user shell with the key read from the environment, save sanitized fixtures, write an ADR naming the adapter family, then build the adapter.
