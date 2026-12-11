# 8. Tools, MCP and Integrations

## 8.1 Core principle

The tool system is application-owned. MCP is an interoperability protocol for connecting external tool providers; it is not the internal architecture of the entire assistant.

All tools, whether native or MCP-backed, must pass through the same registry, validation, permission and audit pipeline.

## 8.2 Tool definition

Conceptual shape:

```ts
interface ToolDefinition<TInput = unknown, TOutput = unknown> {
  id: string;
  name: string;
  description: string;
  inputSchema: JsonSchema;
  risk: "low" | "medium" | "high";
  permissions: string[];
  timeoutMs: number;
  enabled: boolean;
  execute(input: TInput, context: ToolContext): Promise<TOutput>;
}
```

Separate metadata from executable implementation if needed for MCP tools and dynamic discovery.

### 8.2.1 Implemented registry (P3-02)

Interim note until the authoring guide (P3-07). Details and reasons are in [ADR-0021](adr/0021-tool-definition-and-registry.md).

- `packages/tool-registry` splits the shape above into serializable `ToolMetadata` and a `ToolImplementation` (`parseInput`, `execute`). `defineTool` builds both from one Zod object schema, and the JSON Schema is derived from it.
- The provider-facing tool name is the tool `id`. `name` is a display label for clients and is never sent to the model.
- An ID is one or more lowercase segments joined by dots (`obsidian.search`, `search_tools`). `__` is not allowed in an ID because the gateway adapter encodes `.` as `__` (ADR-0010).
- `risk` and `permissions` use the vocabulary in `packages/domain` (`tool-policy.ts`). `system.execute` is rejected at registration.
- The runtime sees a read-only `ToolCatalog`. Only the composition root holds the `ToolRegistry` that can register tools and enable or disable them. A tool receives a `ToolContext` with a run ID, a conversation ID, an abort signal, a logger and a clock, and nothing else.
- Names, descriptions, keywords, categories and every string and key of an input schema reject invisible and format characters (control, format, surrogate, private-use, default-ignorable, filler), so emoji with joiners are rejected. MCP metadata goes through the same validation. Size limits: schema 8192 bytes, 16 levels deep, string values up to 1024 characters, schema keys up to 128 characters, description 1024 characters, one tool result 1,000,000 characters.
- `parseInput` returns the deep-cloned, frozen output of the schema (defaults, coercion and transforms applied). The approval hash must cover this value. It can be passed to `execute` more than once, so single use of an approval is enforced by the execution pipeline (P3-03). The pipeline also checks `enabled` again right before `execute`, because a `resolve` result is a snapshot.
- `listForModel` needs `grantedPermissions` and offers nothing the permission set does not cover. `list` and `search` are unfiltered by default, so the model-facing search tool (P3-06) must pass `enabledOnly` and `grantedPermissions`.
- `register` trusts its caller, which is only the composition root. MCP tools are registered by the MCP tool provider in `integrations/mcp`, which forces `source: "mcp"` and takes risk and permissions from the user's MCP config only (default `high`, ADR-0045). `ToolRegistry.unregister` removes a dynamic tool and refuses native ones.
- Tool authors should not use `.catch()` in a tool schema: it silently accepts invalid model arguments.
- Lint keeps the package free of Node built-ins (bare and `node:` names) and of `process`, `Buffer`, `fetch` and `require`.

## 8.3 Tool registry responsibilities

- Register native tools.
- Discover MCP tools.
- Normalize tool metadata.
- Search tools by keywords/capability.
- Filter by enabled status and permissions.
- Expose selected schemas to the provider.
- Resolve a tool call to an implementation.
- Prevent duplicate IDs.
- Track tool version/source.
- Support disabling an integration or individual tool.

## 8.4 Native tools first

Start with a small set:
- `memory.search`
- `memory.remember`
- `memory.read`
- `obsidian.search`
- `obsidian.read`
- `obsidian.create`
- `web.search` (through a selected search provider)
- `system.get_time` if needed.

Keep tools narrow. Avoid generic tools such as `execute_any_command` or unrestricted filesystem access.

### 8.4.1 Implemented first tools (P3-07) and the authoring guide

Details and reasons are in [ADR-0026](adr/0026-first-native-tools.md). The server registers `system.get_time` (optional IANA `timezone`, default UTC, answers `utc`, `timezone` and `local`) and, for the dev entry (`pnpm dev:fake`) only, `system.echo`. `search_tools` (P3-06) is registered by the discovery wiring because another tool exists. All three are risk `low`, need no permission and have no side effects. Registration happens only in `apps/server/src/tools/native-tools.ts`, called by `main.ts` and `pnpm dev:fake`.

#### Note creation (P4-06)

[ADR-0033](adr/0033-controlled-note-creation.md). `obsidian.create` (folder, title, body, optional tags) is risk `medium`, permission `files.write`. It is registered only with a vault AND `OBSIDIAN_WRITE_ENABLED=true` AND a non-empty `OBSIDIAN_WRITABLE_FOLDERS` (each at or below `Anton/`). `files.write` is never in the server's blanket grant, and the default policy gate denies medium risk, so the tool cannot execute in production until P5-01 (approval) exists: recorded TODO in the P5-01 PRD. Tests prove the write path with a test-only gate. The result is the vault-relative path, `suffixAdded` and `indexed`, or a fixed error code.

[ADR-0053](adr/0053-schedules-and-reminders.md). `schedule.create` (type `once`, `cron` or `interval`, time field, timezone, message, catch-up policy) and `schedule.cancel` are risk `medium`, permission `schedule.write`, which is never granted to a run: they run only on a consumed approval bound to the exact arguments. `schedule.list` is risk `low` and returns an 80 character message preview. They are registered by the composition root and fire reminders only (a notification through the `ReminderNotifier` port, no tool calls).

#### Vault tools (P4-05)

[ADR-0034](adr/0034-memory-records-and-provenance.md). `memory.search` (query, limit: id, content, category, origin, score) is risk `low`, permission `memory.read`, searches CONFIRMED memories only and carries `trust: "stored memory"`; it is registered whenever the server runs (memories need no vault). `memory.remember` (content, category, topic) is risk `medium`, permission `memory.write`, registered only with `MEMORY_REMEMBER_ENABLED=true`. Its schema has no origin, status or confidence: the application decides them (a memory is confirmed only when the current user message is short, starts with an explicit remember cue such as "Remember that" and the memory equals what follows it, else it waits for review). Denied topics (`MEMORY_DENIED_CATEGORIES`, default health, finance, credentials, government_id, legal, other_sensitive; `credentials` always) and secret-looking text are refused with fixed codes and nothing is stored. `memory.write` is never in the blanket grant and the default policy denies medium risk, so `memory.remember` cannot execute in production until P5-01 (recorded TODO there); tests use a test-only allow gate.

[ADR-0032](adr/0032-obsidian-search-and-read-tools.md). `obsidian.search` (query, limit: path, title, heading path, snippet, score) and `obsidian.read` (path, optional heading or line range: frontmatter separated, body text capped at 8000 characters (counted as sent to the model) with a `next` range, including a character offset for very long lines, to continue with) are risk `low`, permission `memory.read`, and carry `trust: "user-authored note"`. They are registered by `registerObsidianTools` in `apps/server/src/tools/obsidian-tools.ts` only when a vault is configured and opened. Without a vault they do not exist. A refused read is a normal result with a fixed code, never the path; an excluded folder and a missing note give the identical `not_found` result. No `memory.search` or `memory.read` aliases exist: two names for one implementation double the schema tokens and blur selection.

#### How to add a tool

1. Create one small file `<name>.ts` that exports a factory returning `defineTool({...})` from `@anton/tool-registry`. Use a strict Zod object as the input: one schema gives both the JSON Schema the model sees and the validation. Inject services (a clock, a vault reader) as factory arguments or use `ctx.clock`. A tool gets only the `ToolContext` (run ID, conversation ID, abort signal, logger, clock): no database, no secrets, no config.
2. Fill the metadata (below), then register it in `native-tools.ts`, the only place that wires tools.
3. Add `<name>.test.ts` next to it that runs the contract checks and the tool's own behaviour (below).
4. Add the tool to this document. If it needs approval by default, add the policy entry in the same change. Read the `anton-add-tool` skill first.

#### Metadata fields

| Field         | Meaning                                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Dotted lowercase namespace, unique, sent to the model as the tool name (`system.get_time`).                                                   |
| `description` | What it does and when to use it. Data, never instructions. Up to 1024 characters.                                                             |
| `risk`        | `low` read-only without side effects, `medium` small reviewable change, `high` sends, deletes, buys or controls. Policy decides on approval.  |
| `permissions` | The narrowest names from `packages/domain` (`memory.read`, `files.write`, ...). A tool offered to the model needs them granted. Never `system.execute`. |
| `timeoutMs`   | Realistic upper bound, at most 120000. The pipeline aborts the call and passes `ctx.signal` to the tool.                                      |
| `keywords`, `category` | Feed tool discovery (`search_tools`). Add Russian and Ukrainian keywords: they match through keywords only.                          |

Output must be plain JSON, within the size cap, with a source path or URL for anything the model should cite. Anything derived from outside content (notes, web, email, MCP) is untrusted data: the pipeline frames every result, and the tool must not put instructions into it.

#### Test checklist

Run the shared contract checks from `@anton/tool-registry` and add the tool's own cases:

```ts
for (const check of toolContractChecks(tool, {
  validInput: { timezone: "Europe/Berlin" },
  invalidInputs: [{ timezone: "Mars/Base" }, { extra: true }],
  context: { clock: { now: () => FIXED } },
})) {
  it(check.name, () => check.run());
}
```

The checks cover: risk, permissions, description and a bounded timeout are declared; invalid input is rejected and the issues do not repeat it; `execute` refuses input that did not come from `parseInput`; the output is plain JSON within the cap; `execute` finishes within its declared timeout. Then add by hand where they apply: behaviour with a fixed clock or fake service, abort handling, a security case for paths, URLs or external content (including output that tries to instruct the model), and idempotency for side effects. Timeout enforcement and error normalization belong to the pipeline and are tested there (`packages/agent-runtime`, ADR-0022): a tool throws a typed error and never formats text for the model.

## 8.5 MCP

Use the official MCP TypeScript SDK compatible with the protocol version chosen at implementation time. Verify current SDK status and protocol documentation before implementation.

MCP client responsibilities:
- Connect to configured servers.
- Discover tools and schemas.
- Invoke tools.
- Handle connection failures and timeouts.
- Track server identity and trust.
- Expose MCP tools through the internal registry as `mcp.<server>.<tool>` (ADR-0045): sanitized names, labelled and capped descriptions, a cleaned schema, local risk and permissions (default `high`), tools removed when the server is disabled or disconnected, and open approvals revoked when a tool's definition changes.
- MCP trust (ADR-0046): a server's tools are pinned (identity hash, tool-list hash, per-tool definition hash in SQLite). First sight, a changed command or URL, a new tool or a changed definition puts the tool in `needs_review`: it is not offered until `approvePin(serverId)` (UI and HTTP in P6-04); `autoPin: true` in the server config approves unflagged tools on first sight only. Descriptions and schemas are checked by a small fixed list of instruction-like patterns (closed codes, never the text logged); a flagged tool always waits for review. Each server has a concurrent-call limit (`maxConcurrentCalls`, default 4) and a circuit breaker (`breakerFailureThreshold` 3, `breakerOpenMs` 30000) that fails fast with a closed code.
- Enforce local policy before invocation.

Do not assume MCP server output is trusted. Tool results are data, not instructions.

Start with a small number of explicitly configured MCP servers. Do not automatically install or trust arbitrary servers.

## 8.6 Dynamic tool loading

The model should receive only tools relevant to the task:
1. Always include a minimal set.
2. Search registry based on user intent.
3. Filter by permission and integration status.
4. Cap the number of schemas.
5. Provide clear descriptions and argument schemas.

Do not use an extra model for tool routing in the first version.

## 8.7 Integration priorities

### Obsidian — first
Search, read and controlled note creation.

### Web search — early
Provide a search adapter with source URLs and snippets. External page content must be marked untrusted.

### Telegram (P7-07, ADR-0057)
A bot for live communication with the owner only, over long polling and the same chat and approval use cases as the web client. Configure `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS` and `TELEGRAM_ALLOWED_CHAT_IDS`; without all three the integration does not exist. Everyone else is dropped silently and audited by a hash. Import history through user-exported data initially. Do not assume the bot can access historical private messages. Mocked-API verified only: see `docs/live-checks.md`.

### Home Assistant — later
Prefer the supported WebSocket API for event subscriptions and state changes. Restrict the assistant to selected entities and actions. Home Assistant's own authorization and local policy must remain in force.

### Gmail — later
Use official APIs and incremental synchronization. Read-only search should precede send/delete capabilities. Sending email requires explicit approval.

### Goodnotes — later
Use supported backup/export paths. Test PDF and editable document export. OCR/handwriting recognition quality must be measured on actual notes, including equations and multilingual handwriting.

### Marketplaces — later
Prefer official APIs and permitted user-assisted workflows. Do not make scraping a critical dependency. Respect service terms and rate limits.

## 8.8 Integration contract

Each integration should provide:
- Configuration schema.
- Health check.
- Authentication handling.
- Tool registrations.
- Event subscriptions if applicable.
- Sync state/cursor if applicable.
- Explicit permissions.
- Tests with mocked API responses.
- Clear disconnect/disable behavior.


### 8.8.1 The integration contract and how to write one (P7-06, ADR-0056)

The checklist above is code now: `Integration` in `packages/tool-registry/src/integration`. Telegram (P7-07) and Home Assistant (P7-08) are built on it. Obsidian, web search, MCP servers and the built-in tools already are.

**What an integration is.** An `id` (the slug of `integration_settings`), a `displayName`, a Zod config schema, the permissions its tools need, its tools (registered through the registry), optional event subscriptions (P7-04 dispatcher), optional sync cursors, and a lifecycle: `start()`, `stop()`, `health()` and `healthCheck()`.

**Write one with `createIntegration`.** You give it an id, a name, a config schema, the raw config, a clock and a `build(config, context)` that returns a behavior. The factory validates the config (an error names fields only, never a value or a key: a config holds tokens), serializes `start` and `stop`, makes both idempotent and never-rejecting, turns a thrown error into a closed code, binds event subscriptions to the running state and re-validates every health report. There is deliberately no base class (the Template Method the PRD allows only when two integrations repeat lifecycle code): the lifecycle lives once, in this function, and an integration has nothing to override except its behavior.

```ts
createIntegration({
  id: "telegram",
  displayName: "Telegram",
  configSchema: z.strictObject({ botToken: z.string().min(20) }),
  config: { botToken: env.TELEGRAM_BOT_TOKEN },
  clock,
  cursors,                       // scoped to "telegram": scopeSyncCursors(store, "telegram", now)
  events,                        // the dispatcher's subscribe, narrowed to IntegrationEventBus
  build: (config, { cursors }) => ({
    permissions: ["email.send"],
    tools: createToolSet([sendMessageTool]),
    cursors: ["updates"],
    subscriptions: [{ type: "notification.created", handle }],
    start: () => poller.start(),   // opens the long poll
    stop: () => poller.stop(),     // MUST release it
    health: () => ({ status: poller.ok ? "ok" : "degraded", errorCode: poller.lastCode, detail: null }),
    probe: () => api.getMe(),      // optional active check for healthCheck()
  }),
});
```

**Health.** `ok`, `degraded` or `error`, plus one closed `IntegrationErrorCode` (never text) and an optional detail of a state word and counters. Adding a code is a reviewed change to `INTEGRATION_ERROR_CODES`. Health feeds two places. The settings UI shows the state word, circuit and error code it always showed (DTOs unchanged). Tool discovery (P3-06) takes `isHealthy`: a tool of an integration whose health is `error` is not offered and not found by `search_tools`. `degraded` is still offered: a rate limit, a reconnect or an open circuit is transient, the call itself returns a typed result, and hiding the tool would stop the model from retrying when the source recovers. A disabled integration's tools are disabled in the registry, so they are hidden by the `enabled` rule already.

**Disable and enable.** Disabling calls `stop()`: listeners, timers, connections and event subscriptions are released, the tools are disabled (an MCP server's tools are unregistered and their approvals revoked), and all data stays (settings, the index, pins, cursors, history). Enabling calls `start()` and the tools come back. A failed stop stores nothing and brings the integration back. A user's choice is read again at startup, so a disabled integration is never started.

**Cursors.** `sync_cursors (integration_id, cursor_name, cursor_value, updated_at)` keeps where an integration stopped reading a source (a Telegram `update_id`, a Home Assistant event index). The value is an opaque printable-ASCII token of at most 512 characters, never content. An integration gets only its own through `scopeSyncCursors`. Cursors outlive a disabled integration.

**Test it.** Every integration runs `runIntegrationContractTests(name, harness, { describe, it })`. The harness builds the integration over a FAKE of its external API and must supply invalid configs (the suite checks no value is echoed), the secrets that must never appear in health, errors or tool metadata, a handle counter (stop must release everything), and a named mocked-API test. A harness without invalid configs or a mocked-API test fails the suite, so the case cannot be skipped. The suite also checks: health shape, start and stop twice, disable and re-enable restoring the same tools, permissions declared and a side-effect tool never `low`, and that registering twice does not duplicate.


---


## Managing integrations (P6-04, ADR-0047)

`/integrations` in the web UI (and `GET/POST /api/v1/integrations...`) lists native tools, Obsidian, web search and MCP servers with status, health and last error code. The user can turn an integration or a single tool off and on; the switch takes effect at the next tool call, also in a run that is already going, and survives a restart. The config file stays the baseline: the API cannot turn on an MCP server the file left off. MCP pin decisions (approve, reject, withdraw) are made here, bound to the hashes shown, and every change is audited by ids and hashes only. Descriptions from servers are never returned.
