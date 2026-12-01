---
type: Decision
title: "Gateway adapter family: OpenAI Chat Completions"
description: "One adapter on the OpenAI Chat Completions protocol serves the IBM gateway, because it verified every capability."
tags: [gateway, adapter, openai-compatible, p1-04]
generated: { by: agent/mcp, at: "2026-12-01T19:30:21Z" }
status: stable
---

Decided 2026-12-01 in `docs/adr/0007-ibm-gateway-contract.md`.

## Decision
Build one plain-fetch adapter on `POST /v1/chat/completions`, with Zod-validated responses and no vendor SDK. The same adapter can serve the other 27 models the gateway lists, by changing IBM_GATEWAY_MODEL.

## Why
It is the only protocol that verified every capability. The Anthropic path adds stream usage but cannot do structured output on this model (Bedrock rejects forced tool_choice), and it ties the adapter to one vendor.

## Rules for the adapter
- Finish reasons map stop, tool_calls, length. Anything else is a malformed response, not a guess.
- Tool arguments are parsed and validated. Invalid JSON is a malformed response.
- Keep a reversible mapping for dotted internal tool names (not yet verified against the gateway).
- Usage costUsd comes only from the response cost header, never from a local price table.
- Never copy an upstream error body into a message or log.

## Revisit when
Stream usage cannot be obtained any other way, or a requirement needs the Anthropic protocol.

# Related Concepts
- [IBM gateway (first model route)](../facts/ibm-gateway.md): The verified gateway facts this decision rests on
- [Provider-agnostic model layer](provider-agnostic-models.md): The adapter implements the provider contract and passes the conformance suite
