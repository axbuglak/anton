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
- `register` trusts its caller, which is only the composition root. MCP tools (P6) get a separate registration entry that forces `source: "mcp"` and `risk: "high"`.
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
- `memory.read`
- `obsidian.search`
- `obsidian.read`
- `obsidian.create`
- `web.search` (through a selected search provider)
- `system.get_time` if needed.

Keep tools narrow. Avoid generic tools such as `execute_any_command` or unrestricted filesystem access.

## 8.5 MCP

Use the official MCP TypeScript SDK compatible with the protocol version chosen at implementation time. Verify current SDK status and protocol documentation before implementation.

MCP client responsibilities:
- Connect to configured servers.
- Discover tools and schemas.
- Invoke tools.
- Handle connection failures and timeouts.
- Track server identity and trust.
- Expose MCP tools through the internal registry.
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

### Telegram — later
Use a bot for live communication. Import history through user-exported data initially. Do not assume the bot can access historical private messages.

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


---

