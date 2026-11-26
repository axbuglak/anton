# P6-01 — MCP client and server config

**Phase:** 6 · **Depends on:** P5-07 · **Size:** M

## Goal
Connect to explicitly configured MCP servers and discover their tools. Nothing is exposed to the model yet (P6-02).

## Scope
- Verify the current official MCP TypeScript SDK and protocol version before choosing. Record this in an ADR.
- `integrations/mcp`: `McpServerConfig` (id, transport stdio or HTTP, command or URL, args, env references, enabled, trust level). Config lives in a user-owned file, and secrets are referenced by env var name only.
- `McpClientManager`: connect, list tools and their schemas, call a tool, disconnect, reconnect with backoff.
- Connection and call timeouts. A health status per server.
- Servers are never installed or trusted automatically. Only configured entries start.

## Out of scope
Registry integration (P6-02). MCP resources and prompts (add later if needed).

## Design
- The SDK is wrapped behind a small `McpConnection` interface (**Adapter**). Tests use a fake connection and one real local test server.
- Child processes for stdio servers get a scrubbed environment: only the variables listed in the config are passed.

## Tasks
- [ ] ADR on SDK and protocol version.
- [ ] Config schema, manager, connection adapter.
- [ ] Tests: discovery, call, timeout, server crash, reconnect, env scrubbing.
- [ ] A tiny local MCP test server under `test/fixtures`.

## Acceptance criteria
- A configured server connects and its tools are listed.
- A crashing or hanging server never blocks or crashes the core.
- No secret values appear in logs or config files.

## Verification
Run against the fixture server and one real, harmless MCP server of the user's choice.

Spec refs: §8.5, §15 Phase 6, §9.2.
