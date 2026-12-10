# ADR-0044: MCP client, SDK choice and server configuration

- Status: Accepted
- Date: 2026-12-10

## Context

P6-01 connects Anton to explicitly configured MCP servers and discovers their tools. Nothing reaches the model or the registry yet (P6-02). MCP servers are third-party code and their output is untrusted data.

## Decision

- **SDK.** `@modelcontextprotocol/sdk` 1.32.2 (the official TypeScript SDK, verified on the npm registry on 2026-12-10), pinned by the lockfile. It speaks protocol `2025-11-25` as the latest and negotiates down to `2024-11-05`. It is the one new dependency; it is used only inside `integrations/mcp` and only for `Client` and the HTTP transport. It brings `zod` as a peer (already in the workspace).
- **Adapter.** The manager depends on a small `McpConnection` interface (connect, listTools, callTool, close, onClose). `createSdkConnection` is the only file that imports the SDK. Manager tests use a fake connection; adapter tests run a real child process (`test/fixtures/fake-mcp-server.mjs`).
- **Own stdio transport.** The SDK's `StdioClientTransport` always merges a default set (HOME, PATH, USER, SHELL...) into the child environment and defaults stderr to inherited. The PRD requires that only configured variables are passed, so `ScrubbedStdioTransport` spawns with exactly the resolved env, `shell: false` and stderr ignored (server diagnostics can echo secrets). Consequence: `command` must be an absolute path and there is no PATH lookup. A server that needs PATH must list it in `env`.
- **Config.** A user-owned JSON file named by `ANTON_MCP_CONFIG_FILE` (unset means no servers). Zod strict schema: `id`, `transport` (`stdio` or `http`), `command`/`args`/`cwd`/`env` or `url`/`headerEnv`, `enabled` (default **false**), `trust` (default `untrusted`, recorded for P6-02), timeouts and `maxOutputChars`. `env` and `headerEnv` map a child name to the NAME of a host variable (upper-case pattern, so a pasted secret fails validation and the issue text never echoes values). HTTP URLs must be https or loopback http. Max 16 servers. An invalid file stops startup; the model and clients cannot change the config.
- **Manager.** `start()` connects enabled servers in parallel and never throws; failures become per-server health (`state`, `lastErrorCode`, `failedAttempts`). Connect and call have SDK timeouts plus an outer guard so an adapter that hangs cannot block the core. A lost connection or a call timeout discards the connection and reconnects with exponential backoff (1 s doubling to 60 s). Logs carry server id, tool count and error code only.
- **Output.** Text parts are joined and capped at `maxOutputChars` (default 100,000) and flagged `truncated`; non-text parts become a fixed placeholder; at most 200 tools per server, descriptions capped at 2,000 characters. Results are returned raw as untrusted data; framing and risk mapping are P6-02.
- **HTTP.** Streamable HTTP transport from the SDK with headers from `headerEnv`. Verified only against types, not a live server (stdio is the tested path).

### Hardening after security review

- **Shutdown.** `wireMcp` returns the manager; `main.ts` awaits `mcp.stop()` in parallel with the server close in the shutdown sequence (no separate signal handlers). `stop()` closes servers with `Promise.all`. A `process.on("exit")` hook SIGKILLs any child still alive.
- **Env mapping.** Source variables starting `ANTON_`, `OBSIDIAN_`, `BRAVE_`, `IBM_GATEWAY_` or `MEMORY_` are rejected, as are child names `LD_*`, `DYLD_*` and `NODE_OPTIONS`. `headerEnv` rejects Host, Content-Type, Content-Length, Accept, Mcp-Session-Id, Transfer-Encoding and Connection. `env_missing` names the target only.
- **URLs** with username, password, query or fragment are rejected.
- **Flapping.** The failure count resets only after a connection stayed up for the stability window (default 30 s, injectable clock).
- **Caps.** Joiners count toward `maxOutputChars`; tool names must match `[A-Za-z0-9_.-]{1,64}` and schemas be at most 16 KiB, else the tool is dropped; the stdio line limit counts bytes.
- **Known limits (not fixed).** The SDK's HTTP transport has no response size bound, so an HTTP server can stream a large body before our output cap applies; HTTP is therefore untested and should be used only with trusted servers until a bound is added. The `args` list is free-form: it is user-written config, and Anton does not inspect it.

## Alternatives

- SDK `StdioClientTransport` with an `env` override: still injects its default variables; rejected.
- Hand-written JSON-RPC client: more code to keep correct against protocol revisions; rejected.
- Auto-discovery of servers from other tools' configs: violates "never trusted automatically"; rejected.

## Consequences

- One new runtime dependency, isolated behind an interface.
- No MCP tool is visible to the model until P6-02, which must force `source: "mcp"` and high risk, validate the schemas under the registry limits and frame results.
- Verified with a local fixture server only; a real third-party server and an HTTP server are pending user checks.
