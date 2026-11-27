# 3. System Architecture

## 3.1 Architectural style

Use a **modular monolith** for the initial system.

One backend process hosts distinct modules. Modules communicate through explicit interfaces and events, not by reaching into each other's internal implementation. The modules can be split into separate processes later if resource isolation, permissions, independent scaling or reliability requires it.

Do not start with microservices.

## 3.2 Logical architecture

```text
                    ┌─────────────────────────────┐
                    │          Clients            │
                    │ Web / Mobile / macOS / Voice│
                    └──────────────┬──────────────┘
                                   │ HTTPS / SSE
                    ┌──────────────▼──────────────┐
                    │        API / BFF            │
                    │ Auth, validation, streaming │
                    └──────────────┬──────────────┘
                                   │
                    ┌──────────────▼──────────────┐
                    │       Anton CORE           │
                    │                             │
                    │ Conversation Service        │
                    │ Agent Runtime               │
                    │ Policy & Approval Engine    │
                    │ Tool Registry               │
                    │ Memory Service               │
                    │ Job / Event Runtime          │
                    └───────┬───────────┬─────────┘
                            │           │
              ┌─────────────▼──┐   ┌────▼─────────────┐
              │ Model Provider │   │ Tool Adapters    │
              │ IBM / Claude   │   │ Native / MCP     │
              │ Future models  │   │ Integrations     │
              └────────────────┘   └──────────────────┘
                            │           │
                    ┌───────▼───────────▼─────────┐
                    │         Persistence          │
                    │ SQLite / Obsidian / files    │
                    └─────────────────────────────┘
```

## 3.3 Module responsibilities

### API layer
- Exposes versioned HTTP endpoints.
- Authenticates clients.
- Validates input.
- Starts application use cases.
- Streams events using SSE.
- Does not contain model orchestration logic.

### Conversation service
- Owns conversation and message lifecycle.
- Builds message history for the agent runtime.
- Persists user, assistant, tool-call and tool-result messages.
- Applies context-window policies.

### Agent runtime
- Coordinates model requests and tool execution.
- Implements the tool-call loop.
- Does not know the IBM gateway's raw protocol.
- Does not directly access integration internals.
- Delegates permission decisions to policy services.

### Model provider layer
- Implements a common model interface.
- Translates internal messages and tools to provider formats.
- Normalizes responses, streaming events, usage and errors.

### Tool registry
- Stores available tool metadata and implementations.
- Supports native tools and MCP-discovered tools.
- Provides tool discovery/search.
- Exposes only relevant tools to a model request.

### Policy and approval engine
- Evaluates tool risk and permission rules.
- Blocks disallowed actions.
- Creates approval requests.
- Verifies approval integrity and expiry before execution.

### Memory service
- Retrieves relevant memories and knowledge.
- Integrates with Obsidian.
- Maintains indexes and provenance.
- Separates operational state from knowledge files.

### Job/event runtime
- Persisting scheduled and queued tasks.
- Dispatches events to registered handlers.
- Recovers due jobs after restart.
- Enforces retries and idempotency.

### Integration modules
Each integration owns its API client, authentication, mapping and tools. Integrations must not bypass policy enforcement.

## 3.4 Dependency direction

Preferred dependency direction:

- API depends on application services.
- Application services depend on domain interfaces.
- Domain logic depends on abstractions, not vendor SDKs.
- Provider adapters implement the model interface.
- Tool adapters implement tool interfaces.
- Database adapters implement repository interfaces.

Avoid circular dependencies. Do not import UI code into the backend or provider SDK types into the domain layer.

## 3.5 Process topology

Initial development:
- One backend process.
- One web development server.
- One SQLite database file.
- One local Obsidian vault path.
- Optional local worker only when a specific processing workload requires it.

Future deployment:
- Same backend application in a container or managed process.
- Persistent volume for SQLite and application data.
- Obsidian vault mounted or synchronized according to a documented strategy.
- Optional isolated worker for OCR or untrusted code/document processing.
- Tailscale or another private access mechanism.

## 3.6 When to split a component

Split a module into a separate process only when there is a concrete reason:
- It needs different permissions.
- It has heavy or incompatible dependencies.
- It must restart independently.
- It can crash or hang the core.
- It has materially different resource needs.
- It needs independent scaling.

Likely future candidate: document/OCR worker. Do not split merely for architectural fashion.


---

