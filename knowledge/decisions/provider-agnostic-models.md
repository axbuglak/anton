---
type: Decision
title: Provider-agnostic model layer
description: The runtime depends on a small ModelProvider contract; vendor shapes stay inside adapters.
tags: [provider, adapter, contract]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

The agent core never imports IBM, Anthropic, OpenAI or any vendor SDK. It uses canonical types for messages, tool calls, tool results, usage, stream events and errors.

## Contract
id, getCapabilities, generate, stream, optional cancel. Cancellation uses AbortSignal.

## Rules
- Capabilities are explicit (streaming, tools, parallel tools, structured output, image input, context length, cancellation). An unsupported feature raises a typed error and is never silently faked.
- Errors are normalized with a retryable flag: auth, rate-limit, timeout, invalid-request, unavailable, malformed-response, cancelled.
- Every adapter passes one shared conformance suite of 12 cases. A fake provider and a mock gateway run in CI. Live gateway tests are opt-in with ANTON_LIVE_TESTS=1.
- No automatic multi-model routing in the first release. Make one provider reliable first.
- Send only the context needed, support configurable redaction, and never log full prompts.

# Related Concepts
- [IBM gateway (first model route)](../facts/ibm-gateway.md): first adapter targets this gateway
