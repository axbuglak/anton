# P1-03 — IBM gateway discovery (done)

**Phase:** 1 · **Depends on:** P1-01 · **Size:** S

## Goal
Establish the verified facts about the IBM gateway before any adapter code. The spec forbids inventing endpoints, auth formats or capabilities (§5.5, §16.1).

## Known so far (from the user)
- Base URL: `https://api.servicesessentials.ibm.com/`
- Auth: static API key sent with the bearer scheme (`Authorization: Bearer <key>`). No token refresh, so no token-lifecycle code is needed.
- The key lives only in `IBM_GATEWAY_API_KEY` in a local `.env`. Never paste it into chat, files or shell history.

Still unknown, and found by probing, not guessing: protocol family, endpoint paths, Sonnet model ID, streaming format, tool-call format, rate limits, error format.

## Scope
Collect and record, from user-supplied docs or official sources:
- Gateway product name; base URL; protocol family (OpenAI-compatible, Anthropic Messages-compatible, or proprietary).
- Authentication method, token lifecycle and required headers.
- Model identifier for Claude Sonnet.
- Streaming format; tool-call request/response format; structured output; image support.
- Rate limits, error format, usage/billing fields, timeout behavior.
- Data retention and processing behavior, if documented.

## Out of scope
Writing the adapter (P1-04+).

## Design
Output is an ADR (`docs/adr/0007-ibm-gateway-contract.md`) plus a filled-in `docs/05_MODEL_PROVIDER_LAYER.md` section. Unknowns are listed as open questions, not guessed. The ADR names which adapter family to build.

## Result
The user ran the probe ([gateway probe guide](../../gateway-probe.md)) on 2026-12-01. Findings and decisions are in [ADR-0007](../../adr/0007-ibm-gateway-contract.md) (the number is 0007, because 0002 to 0006 were taken). Fixtures are in `packages/model-providers/src/adapters/ibm-gateway/fixtures/`.

Not done as written: no gateway documentation was supplied, so the "ask for docs" task was skipped, and the probe script replaced the manual `curl` requests.

## Tasks
- [ ] ~~Ask the user for any gateway docs~~ Skipped: the probe answered the questions, and no docs were supplied. The gateway's retention policy is still unknown (ADR-0007 open questions).
- [x] Probe from the user's shell, with the key read from the environment: try the OpenAI-style (`/v1/chat/completions`, `/v1/models`) and Anthropic-style (`/v1/messages`) paths, and record which one answers. Ask the gateway for its model list if it offers one.
- [x] Confirm text, then streaming, then a tool call. Done by the probe script, which is safer than manual `curl` for the key.
- [x] Record request/response samples with secrets and personal data removed.
- [x] Decide the adapter family and update the open-decisions list.

## Acceptance criteria
- ADR lists each of the items above as confirmed, or explicitly unknown with a plan.
- Sanitized sample fixtures are saved for the adapter tests.
- No credentials in the repo or shell history.

## Verification
Another reader can build the adapter from the ADR and the fixtures without further guessing.

Spec refs: §5.5, §5.9, §16.1, §17.2, §17.3.
