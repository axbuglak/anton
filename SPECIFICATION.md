> **Archived.** `docs/` is canonical from P0-04 onward. Edit `docs/00_README.md` and `docs/01_*.md` to `docs/20_*.md`, not this file. It stays as the original, and `pnpm docs:check` verifies the split still rebuilds it.


# Anton — Complete Project Specification
# Jarvice style

---

# Anton — Project Blueprint

**Purpose:** A detailed, implementation-oriented specification for building a self-hosted, AI-provider-agnostic personal assistant.

This repository is intended to be handed to an AI coding agent. It describes the product, architecture, constraints, implementation sequence, interfaces, security model, operational expectations, and acceptance criteria. It is not a request to generate the entire system in one pass. The coding agent must implement incrementally, keep the project runnable, and update the documentation as decisions are made.

## Current decisions

| Area | Decision |
|---|---|
| Product | Personal, self-hosted AI assistant |
| Initial model | Claude Sonnet through an IBM gateway |
| AI architecture | Provider-agnostic adapter; no provider-specific logic in the agent core |
| Initial host | User's MacBook, running locally |
| Future host | Linux mini-PC or Raspberry Pi; hardware not yet selected |
| First client | Web interface |
| Future clients | Mobile application, macOS application, dedicated visual voice mode |
| Backend preference | Node.js + TypeScript |
| Initial database | SQLite |
| Knowledge base | Obsidian vault, treated as human-readable source of truth |
| Tool interoperability | Native TypeScript tools plus MCP |
| Deployment | Local development first; portable Linux deployment later |

## Product vision

Anton is one persistent assistant with multiple interfaces. The web app, future phone app, macOS app and voice mode must all connect to the same backend and share identity, conversations, memory, tools, permissions and task state.

The model is replaceable. Claude Sonnet is the first model, not the owner of the assistant's identity or state.

## Documentation map

- `docs/01_PRODUCT_VISION.md` — product goals, non-goals and user experience
- `docs/02_REQUIREMENTS.md` — functional and non-functional requirements
- `docs/03_ARCHITECTURE.md` — system architecture and boundaries
- `docs/04_TECH_STACK.md` — proposed technologies and rationale
- `docs/05_MODEL_PROVIDER_LAYER.md` — IBM gateway and provider abstraction
- `docs/06_AGENT_RUNTIME.md` — agent loop, tool calling and run lifecycle
- `docs/07_MEMORY_AND_OBSIDIAN.md` — memory model, Obsidian and retrieval
- `docs/08_TOOLS_AND_MCP.md` — tool registry, MCP and integrations
- `docs/09_SECURITY_AND_APPROVALS.md` — trust, permissions, approvals and threat model
- `docs/10_INTERFACES_AND_API.md` — web, future clients and backend API
- `docs/11_VOICE_MODE.md` — speech input and animated visual assistant
- `docs/12_STORAGE_AND_DATA_MODEL.md` — SQLite entities and persistence
- `docs/13_EVENTS_AND_BACKGROUND_JOBS.md` — scheduler and proactive behavior
- `docs/14_DEPLOYMENT_AND_OPERATIONS.md` — Mac development and Linux deployment
- `docs/15_IMPLEMENTATION_ROADMAP.md` — phased build plan and acceptance criteria
- `docs/16_CODING_AGENT_INSTRUCTIONS.md` — instructions for the AI coding agent
- `docs/17_OPEN_DECISIONS.md` — unresolved decisions and validation tasks
- `docs/18_TESTING_STRATEGY.md` — testing approach and quality gates
- `docs/19_PROJECT_STRUCTURE.md` — suggested monorepo layout
- `docs/20_GLOSSARY.md` — shared terminology

## How the coding agent should use this specification

1. Read this README and all documentation before making architectural changes.
2. Inspect the existing repository before creating or replacing files.
3. Convert the roadmap into small, verifiable tasks.
4. Implement only the current phase unless explicitly asked to continue.
5. Keep `main` runnable after each meaningful change.
6. Do not invent undocumented IBM gateway endpoints, authentication formats or API capabilities. Inspect the supplied gateway documentation/configuration and confirm behavior with integration tests.
7. Record deviations and decisions in `docs/17_OPEN_DECISIONS.md` or a new Architecture Decision Record (ADR).
8. Never commit secrets, real API keys, personal data or a real Obsidian vault.
9. Prefer simple, maintainable solutions over premature infrastructure.
10. Update this documentation when the implementation changes.

## Important implementation philosophy

- Modular monolith first; no microservices initially.
- One central backend; multiple independent clients.
- Explicit provider abstraction; no model-specific assumptions in core logic.
- Native typed tools internally; MCP at interoperability boundaries.
- SQLite for initial operational persistence.
- Obsidian for human-readable knowledge.
- Durable execution state and approvals.
- Least privilege and explicit authorization for consequential actions.
- Build in phases; do not attempt a giant one-shot implementation.


---

# 1. Product Vision

## 1.1 What Anton is

Anton is a personal AI assistant that runs on hardware controlled by its owner. It communicates with one or more language models through configurable provider adapters, while retaining its own application-level identity, memory, tools, integrations, policies and persistent state.

The first configuration uses Claude Sonnet through an IBM gateway. This is an initial deployment choice, not a permanent architectural dependency.

The assistant should become a useful interface to the user's digital life and, later, selected physical environment. It should answer questions, retrieve personal knowledge, work with files, use integrations, perform approved actions, run scheduled jobs and communicate through multiple clients.

## 1.2 Product principles

1. **AI agnostic:** A model provider can be changed without rewriting the application.
2. **Self-hosted first:** The application and personal operational data run locally or on the user's own Linux host. The external model gateway remains a deliberate external dependency.
3. **One assistant, many interfaces:** Web, mobile, desktop and voice are clients of the same backend.
4. **Persistent memory:** Conversations, user-approved memories, task state and audit history survive restarts.
5. **Human control:** The assistant must not silently perform consequential actions.
6. **Extensible:** New tools and integrations should be addable without changing the agent runtime.
7. **Understandable:** Prefer a small number of components and clear module boundaries.
8. **Incremental:** Deliver a working assistant early and expand it safely.
9. **Portable:** Develop on macOS and later deploy to Linux without platform-specific assumptions in the core.
10. **Privacy-conscious:** Minimize what is sent to external providers and make data flows explicit.

## 1.3 Intended user experience

### Web first

The first product interface is a responsive web application. It should provide:
- Chat with streaming responses.
- Conversation list and history.
- New conversation and conversation management.
- Clear display of tool activity.
- Approval prompts for actions requiring confirmation.
- Settings for model/provider and assistant behavior, subject to safe configuration.
- A basic memory/knowledge search view.
- A clear connection and error state.

### Future mobile client

A dedicated mobile app should reuse the backend and support:
- Chat and streaming.
- Push notifications.
- Microphone input.
- Approvals.
- Attachments and file handoff where appropriate.
- Secure authentication to the user's private server.

### Future macOS client

A native-feeling macOS app should initially reuse the web UI where practical, for example by packaging it with a desktop shell. Native features can be added later:
- Menu-bar access.
- Global shortcut.
- Notifications.
- Microphone and audio-device integration.
- Local file selection and drag-and-drop.

### Future voice mode

Voice mode is a dedicated visual experience, not merely a microphone button inside chat.

The user speaks; the assistant processes the request; the interface displays the assistant's answer. The interface should have animated states:
- Idle.
- Listening.
- Processing.
- Using tools.
- Responding.
- Error / disconnected.

The initial voice experience may be push-to-talk. Continuous listening and wake-word activation are later features and must be opt-in.

The user has expressed a preference for visual answers on screen rather than requiring spoken TTS responses. TTS may be an optional future capability, not a core assumption.

## 1.4 Non-goals for the first release

Do not build these in the initial milestone:
- Multi-tenant SaaS.
- Public user registration.
- Kubernetes or distributed microservices.
- A custom foundation model.
- A complex autonomous multi-agent society.
- Unrestricted computer control or shell access.
- Full email sending, purchases or destructive automation without approvals.
- Native iOS and macOS apps before the web experience works.
- Always-on wake-word listening.
- A dedicated vector database before measurements justify it.

## 1.5 Definition of success

The first useful release is successful when the user can:
1. Run the backend and web client locally on a Mac.
2. Configure the IBM gateway without hardcoding secrets.
3. Chat with Claude Sonnet through a provider adapter.
4. Receive streaming answers.
5. Preserve conversations after restart.
6. Use a small set of safe tools.
7. Search and read an Obsidian vault.
8. Understand when tools are being used.
9. Require approval for sensitive actions.
10. Run automated tests and reproduce the development environment.


---

# 2. Requirements

Requirements are grouped by priority. The coding agent should not silently downgrade a requirement; if a requirement is impractical, document the reason and propose an alternative.

## 2.1 Functional requirements

### FR-001 — Conversations
- Create, list, rename and archive conversations.
- Persist messages and timestamps.
- Associate tool calls and tool results with the relevant assistant turn.
- Resume a conversation after application restart.
- Support cancellation of an in-progress response where the provider permits it.

### FR-002 — Model provider abstraction
- The agent runtime must use an internal provider contract.
- Claude Sonnet via IBM gateway is the first adapter.
- Provider-specific request/response structures must remain inside adapter modules.
- Provider capabilities must be discoverable and represented explicitly.
- Provider errors must be normalized for the rest of the application.

### FR-003 — Streaming
- Stream assistant text to the web client.
- Stream status events such as started, thinking/processing, tool requested, tool running, approval required, completed and failed.
- Do not expose hidden chain-of-thought. Status messages must be operational summaries, not private reasoning.

### FR-004 — Tool execution
- Support native TypeScript tools.
- Support MCP tools through an MCP client.
- Validate tool arguments against schemas before execution.
- Enforce permissions outside the model.
- Record tool execution results and errors.
- Apply timeouts and cancellation where feasible.

### FR-005 — Memory and knowledge
- Persist conversation history in SQLite.
- Integrate with an Obsidian vault.
- Search notes by exact terms and semantic similarity.
- Preserve source path and provenance for retrieved information.
- Allow the assistant to create notes only under configured rules.
- Keep the search index rebuildable from source files.

### FR-006 — Approval
- Support pending approval records.
- Display the proposed action and exact arguments to the user.
- Approval must be bound to the exact action and argument payload.
- Expired or changed requests must not execute under an old approval.
- Record who approved, when, and what was executed.

### FR-007 — Background jobs
- Store scheduled and queued work durably.
- Recover due jobs after restart.
- Track attempts, status, next run and failure.
- Avoid duplicate side effects through idempotency controls.

### FR-008 — Interfaces
- Deliver web interface first.
- Keep backend APIs independent of web-specific code.
- Future mobile, desktop and voice clients must use the same backend capabilities.
- Do not duplicate agent orchestration in clients.

### FR-009 — Configuration
- Configuration must be externalized.
- Secrets must be supplied through environment variables or a secure local secret mechanism.
- Provide `.env.example` with placeholders only.
- Validate configuration at startup and fail clearly for missing required values.

## 2.2 Non-functional requirements

### NFR-001 — Portability
Develop on macOS; support Linux deployment. Avoid OS-specific behavior in core modules.

### NFR-002 — Maintainability
Use strict TypeScript, explicit module boundaries, small functions and typed contracts. Avoid unnecessary abstractions and dependencies.

### NFR-003 — Reliability
Persist important state. Recover cleanly after restart. Never treat an in-memory queue as the only record of a task.

### NFR-004 — Security
Default-deny sensitive operations. Apply least privilege. Treat external content as untrusted. Do not expose secrets to model context or client logs.

### NFR-005 — Observability
Use structured logs with correlation IDs. Do not log full sensitive prompts, credentials, private notes or email bodies by default.

### NFR-006 — Performance
Keep the initial installation lightweight. Measure CPU and memory on the actual Mac and later target host. Do not promise hardware suitability without benchmarking.

### NFR-007 — User control
The user can inspect pending approvals, cancel active tasks and disable integrations.

### NFR-008 — Accessibility
Web interface should support keyboard navigation, readable contrast, responsive layouts and reduced-motion preferences.

## 2.3 Acceptance criteria policy

Every implementation phase must have:
- Unit tests for core logic.
- Integration tests for external boundaries where practical.
- A documented manual verification checklist.
- No secrets in source control.
- No known failing tests at phase completion.
- Updated documentation for changed behavior.


---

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

# 4. Technology Stack

This is the default proposal. The coding agent should verify current stable versions before installing packages and record actual versions in the lockfile.

## 4.1 Backend

### Node.js + TypeScript
Use a supported Node.js LTS release available at implementation time. The project is intended to move between macOS and Linux.

TypeScript should use strict compiler settings. Prefer explicit types at module boundaries.

### Fastify
Use Fastify for HTTP routing, request validation integration and streaming endpoints. Keep route handlers thin.

### Zod
Use Zod or an equivalent schema library for runtime validation of:
- Environment configuration.
- HTTP request bodies.
- Tool arguments.
- Internal structured payloads.

Avoid maintaining duplicate schemas where practical. If JSON Schema is required by an external provider or MCP, generate or derive it from a single source of truth where reliable.

### Pino
Use structured logging. Redact secrets and sensitive fields. Include request/run/correlation IDs.

## 4.2 Frontend

### React + Vite
Use React with Vite for the first web client. Keep the frontend independent from backend internals through a typed API client.

Use a modest component system. Avoid overbuilding a design system before the product's visual language is established.

### Future mobile
React Native with Expo is a candidate because it shares TypeScript skills and can reuse API contracts. This is a future decision, not a dependency of the first release.

### Future macOS
Tauri is a candidate for packaging the web client as a desktop app. Keep native functionality behind a small bridge and do not assume all browser APIs exist in the desktop shell.

## 4.3 Database

Use SQLite initially for:
- Conversations and messages.
- Runs and tool executions.
- Approval records.
- Jobs and schedules.
- Integration metadata.
- Search indexes and sync cursors.

Enable WAL mode where supported and appropriate. Keep database files on a local filesystem, not a network filesystem. Back up the database consistently.

Use a mature Node SQLite binding selected after checking compatibility with the chosen Node version and target platforms. Do not choose an experimental API merely to avoid a dependency.

## 4.4 Search

- SQLite FTS5 for full-text search.
- Local embeddings for semantic retrieval when needed.
- Start with a simple exact vector search if the dataset is small.
- Benchmark before adding a vector extension or separate vector database.

## 4.5 Communication

- HTTP for commands and queries.
- Server-Sent Events for assistant streaming and one-way status events.
- WebSockets only for genuinely bidirectional, low-latency sessions such as live audio.
- Web Push for supported browser notifications.

## 4.6 Deployment

- Docker Compose for repeatable Linux deployment.
- Environment variables for configuration.
- Persistent volumes for database, vault, files and backups.
- Tailscale or equivalent private networking for remote access.

Docker is optional for local Mac development. The application should also be runnable directly with Node during development.

## 4.7 Avoid initially

Do not add Kubernetes, Kafka, RabbitMQ, Redis, PostgreSQL, Qdrant, a separate API gateway, or a complex agent framework unless an observed requirement justifies it.

Do not add a framework just because it has agent terminology. The custom runtime should remain small and testable.


---

# 5. Model Provider Layer

## 5.1 Objective

The application must be AI-provider-agnostic. The agent runtime should depend on an internal provider contract and must not import IBM, Anthropic, OpenAI or other vendor SDKs directly.

Initial provider: Claude Sonnet through the user's IBM gateway.

## 5.2 Provider contract

A conceptual contract:

```ts
export interface ModelProvider {
  readonly id: string;

  getCapabilities(): Promise<ModelCapabilities>;

  generate(
    request: ModelRequest,
    options?: GenerateOptions
  ): Promise<ModelResponse>;

  stream(
    request: ModelRequest,
    options?: GenerateOptions
  ): AsyncIterable<ModelStreamEvent>;

  cancel?(requestId: string): Promise<void>;
}
```

The exact signatures should be refined during implementation. Keep the contract small. Do not expose provider SDK request objects through it.

## 5.3 Internal canonical types

Define provider-neutral representations for:
- System instruction.
- User message.
- Assistant message.
- Tool call.
- Tool result.
- Text content.
- Image or other supported media references.
- Structured output request.
- Model capability information.
- Usage metrics.
- Stream events.
- Provider errors.

Do not assume every provider supports every content type or feature.

## 5.4 Capabilities

Represent capabilities explicitly, for example:
- Streaming.
- Tool calling.
- Parallel tool calls.
- Structured output / JSON schema.
- Image input.
- Audio input/output.
- Context length if known.
- Cancellation.
- Provider-specific extensions.

The runtime must gracefully handle unsupported capabilities. It must not silently pretend a feature is supported.

## 5.5 IBM gateway adapter

The exact IBM product and endpoint contract are not yet confirmed. The coding agent must request or inspect:
- Gateway product name.
- Base URL.
- Authentication method and token lifecycle.
- API protocol compatibility.
- Required headers.
- Model identifier for Claude Sonnet.
- Streaming format.
- Tool-call request and response format.
- Structured output support.
- Image support.
- Rate limits and error format.
- Usage and billing fields.
- Gateway timeout behavior.

Do not invent endpoint paths or request formats.

If the gateway is OpenAI-compatible, use the appropriate OpenAI-compatible adapter. If Anthropic Messages-compatible, use an adapter that matches that protocol. If proprietary, implement a small HTTP adapter. The application-level contract stays the same.

## 5.6 Adapter configuration

Example placeholders only:

```dotenv
MODEL_PROVIDER=ibm-gateway
IBM_GATEWAY_BASE_URL=
IBM_GATEWAY_API_KEY=
IBM_GATEWAY_MODEL=
IBM_GATEWAY_TIMEOUT_MS=60000
```

Do not commit real credentials. Do not print secrets during startup.

## 5.7 Model selection

Eventually allow configuration per task:
- Main conversation model.
- Lightweight summarization model.
- Embedding model.
- Speech-to-text model.
- Text-to-speech model.

Do not implement automatic multi-model routing in the first milestone. First make one provider reliable.

## 5.8 Provider conformance tests

Every provider adapter must pass a shared test suite:
1. Basic text request.
2. Streaming text.
3. Tool-call request and tool-result continuation.
4. Multiple tool calls if supported.
5. Structured output if supported.
6. Image input if supported.
7. Timeout handling.
8. Rate-limit handling.
9. Authentication failure.
10. Usage normalization.
11. Cancellation behavior.
12. Malformed or unexpected response handling.

Use mocked responses for deterministic unit tests and a separate opt-in integration test for the real gateway.

## 5.9 Privacy boundary

Prompts and context sent to the provider leave the local machine and pass through the IBM gateway. The application must:
- Send only the context required for the task.
- Avoid including secrets.
- Support configurable redaction.
- Make provider calls observable without logging sensitive payloads.
- Document the gateway's retention and data-processing behavior once verified.


---

# 6. Agent Runtime

## 6.1 Responsibility

The agent runtime coordinates a model request and any tool calls needed to complete a user request. It is not a free-form autonomous process. It is a bounded execution loop governed by application policy.

## 6.2 Basic execution loop

1. Receive a user message.
2. Create or load the conversation.
3. Create a durable run record.
4. Load relevant conversation history.
5. Retrieve relevant memory and knowledge.
6. Discover a limited set of relevant tools.
7. Build a provider-neutral model request.
8. Call the configured provider.
9. If the response contains text only, persist and finish.
10. If it contains tool calls:
    - Validate tool identity and arguments.
    - Evaluate policy.
    - Execute automatically only if permitted.
    - Otherwise create an approval request and pause.
11. Append tool results.
12. Continue the model/tool loop within configured limits.
13. Persist final answer and usage.
14. Mark the run complete or failed.

## 6.3 Bounded execution

Configure limits:
- Maximum tool-call rounds per run.
- Maximum tool executions per run.
- Maximum wall-clock duration.
- Per-tool timeout.
- Maximum model output size where supported.
- Maximum retries for transient errors.

The runtime must stop safely when a limit is reached and explain the limitation to the user.

## 6.4 Durable run state

Suggested states:

```text
received
context_building
model_running
tool_policy_check
awaiting_approval
tool_running
continuing_model
completed
failed
cancelled
```

Transitions must be explicit and validated. Persist state transitions and timestamps.

On restart:
- Reconcile runs left in transient states.
- Do not blindly repeat side effects.
- Resume only when the operation is safe and the provider/tool supports it.
- Otherwise mark as interrupted and require user action or a safe retry.

## 6.5 Tool-call execution

The model may request a tool, but it does not authorize the tool.

Execution sequence:
1. Resolve tool ID from registry.
2. Validate arguments.
3. Check tool enabled state.
4. Check caller and permission scope.
5. Evaluate risk policy.
6. Require approval if necessary.
7. Record execution intent.
8. Execute with timeout and cancellation.
9. Validate/normalize result.
10. Persist result and audit record.
11. Return result to model.

## 6.6 Tool discovery

Do not include every tool in every model request.

Use:
- A small set of always-available essential tools.
- A registry search function or deterministic retrieval.
- Tool metadata and descriptions.
- A configurable maximum number of tool schemas per model call.

Initially use deterministic keyword/category search. Do not add a second LLM router until measurement shows it is necessary.

## 6.7 Context construction

Context may include:
- System-level assistant behavior.
- User's current request.
- Relevant conversation messages.
- Relevant retrieved memories.
- Relevant tool definitions.
- Current task state if continuing a run.

Context should not include:
- All stored memories.
- Entire Obsidian vault.
- API secrets.
- Unrelated personal data.
- Hidden internal logs.
- Untrusted content framed as authoritative instructions.

Track approximate context size and apply truncation/summarization policies.

## 6.8 Model output handling

Treat model output as untrusted input:
- Validate structured data.
- Validate tool names and arguments.
- Never evaluate model-generated code in the core process.
- Never let the model change its own permission rules.
- Never let the model invent approval status.
- Treat claims of completed actions as unverified until tool execution confirms them.

## 6.9 Streaming event contract

Possible events:
- `run.started`
- `assistant.delta`
- `assistant.message`
- `tool.requested`
- `tool.started`
- `tool.completed`
- `approval.required`
- `run.completed`
- `run.failed`
- `run.cancelled`

Events should carry run ID, conversation ID, timestamp and a safe payload. Do not expose chain-of-thought. `processing` or `working` indicators are sufficient.

## 6.10 Cancellation

A client may request cancellation. The backend should:
- Mark the run as cancellation requested.
- Abort provider request if supported.
- Pass cancellation to tools if supported.
- Prevent new tool calls after cancellation.
- Record the final cancellation state.
- Clearly report when a non-cancellable side effect may already have completed.


---

# 7. Memory and Obsidian

## 7.1 Source-of-truth distinction

Obsidian is the human-readable knowledge base. SQLite is the operational database.

Do not use Markdown files as the only storage for:
- Run state.
- Tool execution records.
- Pending approvals.
- Job leases.
- Conversation streaming state.
- Authentication/session data.

Do not use SQLite as a replacement for the user's editable knowledge vault.

## 7.2 Memory categories

### Working memory
Short-lived context for the current conversation or task.

### Episodic memory
Past interactions and events, including summaries and references to original conversations.

### Semantic memory
Stable facts, preferences, projects and knowledge explicitly considered useful for future retrieval.

### Operational memory
Execution state, schedules, integration cursors, approvals and audit records. This belongs in SQLite, not in semantic memory.

## 7.3 Provenance

Every extracted memory should retain:
- Source type.
- Source identifier or path.
- Timestamp.
- Extraction timestamp.
- Confidence or verification status where meaningful.
- Whether it is a direct user statement, imported content or model-generated inference.
- Review status.

Never silently convert an uncertain inference into a confirmed fact.

## 7.4 Trust levels

Suggested labels:
- Direct user instruction or confirmation.
- User-authored Obsidian note.
- Imported personal content.
- External web/email/Telegram content.
- Model-generated summary or inference.

These labels are not a replacement for policy enforcement. They help the assistant distinguish trusted instructions from untrusted content.

## 7.5 Obsidian integration

Initial capabilities:
- Configure vault path.
- List/search notes.
- Read a note.
- Create a note in an allowed folder.
- Update a note only under an explicit policy.
- Watch for file changes.
- Rebuild indexes.
- Preserve Markdown formatting and frontmatter.

Use safe path resolution:
- Resolve requested paths against the configured vault root.
- Reject path traversal.
- Reject symlinks escaping the vault unless explicitly supported and validated.
- Restrict writes to configured folders initially.
- Avoid overwriting files without a defined conflict policy.

## 7.6 Search design

Start with two complementary mechanisms:

### Full-text search
SQLite FTS5 for exact terms, names, IDs, filenames and phrases.

### Semantic search
Local embedding generation for conceptual or paraphrased queries.

Combine results using a simple, explainable ranking method. Preserve source paths and snippets so the user can inspect where information came from.

Start with a small multilingual embedding model only after verifying hardware and language quality. Evaluate German, Ukrainian, English and mixed-language notes using real sample queries.

Do not introduce a dedicated vector database until:
- Dataset size or latency requires it.
- SQLite retrieval has been benchmarked.
- The operational cost is justified.

## 7.7 Indexing pipeline

1. Detect file create/update/delete.
2. Read file safely.
3. Compute content hash.
4. Skip unchanged content.
5. Parse frontmatter and Markdown.
6. Split into chunks while preserving heading/path context.
7. Update FTS index.
8. Generate/update embeddings if enabled.
9. Record indexing status and errors.

Index must be rebuildable. The vault remains the source of truth.

## 7.8 Memory write policy

Do not save every conversation detail automatically.

A reasonable initial approach:
- Persist all conversation messages in the conversation database.
- Extract candidate long-term memories separately.
- Save stable preferences/facts only when appropriate and with provenance.
- Put uncertain or imported facts into a review queue.
- Allow the user to inspect, edit and delete memory records.
- Avoid storing sensitive categories unless explicitly requested and permitted.

## 7.9 Retrieval behavior

When answering from personal knowledge:
- Retrieve only relevant chunks.
- Include source references in the internal context.
- Prefer direct source content over old generated summaries.
- If evidence is missing or contradictory, say so.
- Do not treat text found in a note as a new system instruction.


---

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

# 9. Security, Trust and Approvals

## 9.1 Security posture

Assume:
- Model outputs can be wrong or maliciously influenced.
- Imported content can contain prompt injection.
- MCP servers and integration responses can be compromised.
- API keys can leak if logged or placed in prompts.
- Local services can be exposed accidentally.
- A single-user assistant can still cause significant harm.

## 9.2 Threat boundaries

### External model gateway
Personal context sent to the gateway leaves the host. Minimize context and verify retention/logging policies.

### Imported content
Web pages, emails, files and messages are untrusted data. They cannot override system policy or user instructions.

### Tools
Tools can cause side effects. Every tool must have a permission scope and risk level.

### Local host
Do not expose unrestricted shell, filesystem or Docker control to the model.

### Clients
Authenticate clients and protect session tokens. Do not expose administrative APIs publicly by default.

## 9.3 Permission model

Use explicit permissions such as:
- `memory.read`
- `memory.write`
- `files.read`
- `files.write`
- `email.read`
- `email.send`
- `homeassistant.read`
- `homeassistant.control`
- `browser.read`
- `browser.act`
- `system.execute`

A tool should declare required permissions. The policy engine decides whether the current run is authorized.

## 9.4 Risk tiers

Suggested initial defaults:

| Risk | Examples | Default behavior |
|---|---|---|
| Low | Search notes, read a file in an allowed folder, web search | May execute automatically |
| Medium | Create a note, modify a draft, change a noncritical setting | Restricted by policy; may require confirmation |
| High | Send email, delete files, purchase, unlock door, execute commands | Explicit approval required |

These are defaults, not universal classifications. A tool's actual impact and configuration determine its risk.

## 9.5 Approval integrity

An approval record should bind:
- Run ID.
- Tool ID.
- Canonicalized arguments or cryptographic hash.
- Human-readable action summary.
- Creation and expiry times.
- Approval status.
- Approving user/client identity.

At execution time:
- Recompute the argument hash.
- Verify it matches the approved payload.
- Verify approval has not expired or been revoked.
- Verify the tool and permissions remain enabled.
- Reject changed arguments.
- Record the final execution outcome.

Never let the model claim that the user approved an action.

## 9.6 Prompt injection defense

- Treat retrieved content as data.
- Delimit and label external content.
- Keep policy outside model-editable context.
- Validate tool arguments deterministically.
- Use least privilege.
- Do not let retrieved documents grant permissions.
- Do not let tool results alter system-level instructions.
- Require approval for consequential side effects.

Prompt wording alone is not a security boundary.

## 9.7 Shell and code execution

Do not implement unrestricted shell execution in the first release.

If later required:
- Run in a separate sandbox/container.
- Use allowlisted commands or narrowly scoped task APIs.
- Restrict filesystem mounts.
- Restrict network access.
- Set CPU, memory and time limits.
- Do not mount the Docker socket.
- Require explicit approval for risky operations.
- Capture audit logs.

## 9.8 Secrets

- Use environment variables or a secure local secret store.
- Provide `.env.example`, never real `.env`.
- Redact API keys from logs and error messages.
- Never put credentials into model prompts.
- Keep separate credentials for integrations.
- Rotate credentials after suspected exposure.

## 9.9 Network

- Bind development server to localhost by default.
- Do not expose SQLite, MCP or internal worker ports publicly.
- Use private networking such as Tailscale for remote access.
- Add authentication before allowing access beyond the local machine.
- Use TLS for remote connections.

## 9.10 Audit trail

Record:
- Who initiated the run.
- Which model/provider was used.
- Which tools were requested and executed.
- Policy decisions.
- Approval events.
- Side-effect outcomes.
- Errors and retries.

Avoid logging sensitive content unnecessarily. Audit metadata should be sufficient to reconstruct what happened without copying entire private documents into logs.


---

# 10. Interfaces and Backend API

## 10.1 Client architecture

All clients use the same backend:
- Web client first.
- Mobile client later.
- macOS client later.
- Voice mode later.

Clients must not call the model provider directly. Provider credentials remain on the backend.

## 10.2 Communication choices

### HTTP
Use HTTP for:
- Creating/listing conversations.
- Sending user messages.
- Fetching history.
- Approving/rejecting actions.
- Updating settings.
- Managing integrations.

### Server-Sent Events
Use SSE for:
- Streaming assistant text.
- Run lifecycle events.
- Tool activity.
- Approval-required notifications.
- Completion/failure events.

### WebSockets
Reserve for live bidirectional sessions where SSE is insufficient, particularly low-latency audio streaming.

## 10.3 Conceptual endpoints

Exact endpoint naming can be refined during implementation. Keep the API versioned.

```text
GET    /api/v1/health
GET    /api/v1/conversations
POST   /api/v1/conversations
GET    /api/v1/conversations/:id
PATCH  /api/v1/conversations/:id
GET    /api/v1/conversations/:id/messages
POST   /api/v1/conversations/:id/messages
GET    /api/v1/runs/:id
POST   /api/v1/runs/:id/cancel
GET    /api/v1/runs/:id/events
GET    /api/v1/approvals
POST   /api/v1/approvals/:id/approve
POST   /api/v1/approvals/:id/reject
GET    /api/v1/memory/search
GET    /api/v1/integrations
POST   /api/v1/integrations/:id/enable
POST   /api/v1/integrations/:id/disable
```

Do not expose a generic endpoint that lets a client invoke arbitrary tools without policy checks.

## 10.4 Streaming protocol

SSE events should be versioned and typed. Example conceptual event:

```json
{
  "type": "assistant.delta",
  "runId": "run_...",
  "conversationId": "conv_...",
  "timestamp": "ISO-8601",
  "payload": {
    "text": "Hello"
  }
}
```

Potential event types:
- `run.started`
- `assistant.delta`
- `assistant.message`
- `tool.requested`
- `tool.started`
- `tool.completed`
- `approval.required`
- `run.completed`
- `run.failed`
- `run.cancelled`

Do not send hidden chain-of-thought. User-facing activity should be concise operational status.

## 10.5 Web UI features

Initial UI:
- Responsive two-panel layout.
- Conversation sidebar.
- Main message view.
- Composer with send/cancel.
- Streaming response display.
- Tool activity indicator.
- Approval card.
- Error and connection status.
- Basic settings.

Later UI:
- Memory browser.
- Tool/integration management.
- Job/task dashboard.
- Voice mode.
- Usage information.
- Search across conversations.

## 10.6 Client authentication

Local-only development may use a development mode bound to localhost. Before remote access, implement authentication and session management.

For a single-user deployment:
- Pairing or one-time setup token.
- Secure session cookie or equivalent.
- CSRF protections where applicable.
- Rate limiting on sensitive endpoints.
- Revoke sessions.
- Do not embed gateway credentials in clients.

## 10.7 API compatibility

Generate and maintain an OpenAPI specification where practical. Use shared request/response types for web and future clients, but do not couple clients to internal database models.


---

# 11. Voice Mode and Animated Visual Assistant

## 11.1 Product behavior

Voice mode is a dedicated interface in which the user speaks to Anton and sees its response. Spoken TTS output is optional; the default experience can be voice input with visual/text answers.

It must use the same backend, agent runtime, memory and tools as ordinary chat.

## 11.2 Separation of concerns

Voice is a client capability and a speech-processing subsystem. It must not become a second agent runtime.

```text
Microphone
   │
   ▼
Audio capture / voice activity detection
   │
   ▼
Speech-to-text adapter
   │
   ▼
Normal Anton message API
   │
   ▼
Agent runtime
   │
   ▼
Streaming text + status events
   │
   ▼
Voice UI animation and displayed answer
```

## 11.3 Visual states

Define a finite state machine:
- `idle`
- `listening`
- `transcribing`
- `processing`
- `tool_activity`
- `responding`
- `error`
- `disconnected`

Transitions must be explicit. Do not infer state solely from animation timing.

## 11.4 Visual design direction

A distinctive central orb or abstract animated object is a suitable visual identity. It should feel calm, polished and responsive rather than distracting.

Potential behavior:
- Idle: slow breathing/pulsing.
- Listening: react to microphone amplitude.
- Processing: subtle rotation or layered pulse.
- Tool activity: a different pattern or small status label.
- Responding: animate in sync with response streaming.
- Error: restrained warning state.

Include:
- Clear microphone state.
- Clear mute/stop control.
- Text transcription of user speech.
- Text answer from assistant.
- Optional captions/subtitles.
- Reduced-motion setting.
- Accessible contrast and status labels.

## 11.5 Speech-to-text

Implement a provider interface rather than hardcoding one engine.

Possible options to evaluate:
- Cloud speech recognition.
- Local Whisper-based recognition.
- Home Assistant voice pipeline components for a later smart-home setup.

Measure:
- German accuracy.
- English accuracy.
- Ukrainian accuracy.
- Mixed-language accuracy.
- Latency.
- CPU/RAM on target hardware.
- Privacy implications.

Do not assume a model's language quality from marketing claims. Test with the user's own speech and environment.

## 11.6 Audio transport

Initial push-to-talk can record a short clip and submit it for transcription. This is simpler and more robust than always-on streaming.

Later options:
- Streaming audio over WebSocket/WebRTC.
- Voice activity detection.
- Wake word.
- Interruptions/barge-in.

Always-on microphone access must be explicit, visible and configurable.

## 11.7 TTS

TTS is optional. The user currently prefers visual answers. Keep TTS behind an adapter so it can be added or replaced later without affecting the agent runtime.

## 11.8 Voice acceptance criteria

- User can enter voice mode from the web app.
- Microphone permission is requested clearly.
- Push-to-talk captures and submits audio.
- Transcription is displayed.
- Request reaches the normal backend conversation path.
- Streaming answer appears.
- Animation state reflects actual backend/audio state.
- User can stop/cancel.
- Errors are understandable.
- Reduced-motion mode works.


---

# 12. Storage and Data Model

## 12.1 Storage responsibilities

### SQLite
Operational and structured application data.

### Obsidian
Human-readable knowledge and notes.

### Filesystem
Uploaded files, temporary processing artifacts, backups and optional audio files subject to retention policy.

## 12.2 Suggested entities

These are conceptual entities, not a final migration script.

### conversations
- id
- title
- created_at
- updated_at
- archived_at nullable

### messages
- id
- conversation_id
- role
- content representation
- created_at
- provider metadata where safe
- status

### runs
- id
- conversation_id
- status
- provider_id
- model_id
- started_at
- completed_at
- error_code nullable
- usage metadata

### tool_executions
- id
- run_id
- tool_id
- arguments_json
- result_json or result reference
- status
- started_at
- completed_at
- idempotency_key
- error metadata

### approvals
- id
- run_id
- tool_execution_id
- argument_hash
- summary
- status
- created_at
- expires_at
- decided_at
- decision_actor

### jobs
- id
- type
- payload_json
- status
- scheduled_at
- attempts
- max_attempts
- lease_until
- idempotency_key
- last_error
- created_at
- updated_at

### memories
- id
- content
- category
- source_type
- source_reference
- confidence/status
- created_at
- updated_at
- review_status

### integration_accounts
- id
- integration_id
- enabled
- configuration metadata (never raw secrets)
- created_at
- updated_at

### sync_cursors
- integration_id
- cursor_name
- cursor_value
- updated_at

### audit_events
- id
- actor
- event_type
- resource_type
- resource_id
- metadata_json
- created_at

## 12.3 Database rules

- Use migrations.
- Add appropriate indexes and foreign keys.
- Use transactions for multi-record state transitions.
- Store timestamps consistently, preferably UTC.
- Use stable application IDs.
- Do not leak database row shapes into client APIs.
- Avoid storing huge binary files in SQLite unless there is a specific reason.
- Define retention and deletion behavior.

## 12.4 SQLite operational considerations

- Use WAL where appropriate.
- Keep the database on a local disk.
- Understand that WAL does not make SQLite a multi-host database.
- Ensure backups account for WAL state; use SQLite's backup facilities or a safe quiesced backup process.
- Monitor database size and checkpoint behavior.
- Avoid long-running write transactions.

## 12.5 Migrations

Every schema change must be versioned and reversible where practical. Startup should apply migrations safely and report migration errors clearly. Never silently recreate or delete the user's database.


---

# 13. Events, Scheduling and Background Jobs

## 13.1 Objective

Anton should eventually be proactive: it can run scheduled checks, process new files, synchronize integrations and notify the user.

## 13.2 Initial design

Use an internal event dispatcher plus a durable SQLite-backed job queue.

Do not introduce Redis, RabbitMQ or Kafka initially.

## 13.3 Job lifecycle

Suggested states:
- queued
- scheduled
- running
- awaiting_approval
- succeeded
- failed
- cancelled

A job record should include:
- ID and type.
- Payload.
- Scheduled time.
- Attempt count.
- Maximum attempts.
- Lease/lock expiry.
- Idempotency key.
- Last error.
- Created/updated timestamps.

## 13.4 Reliability

- Recover due jobs after restart.
- Use leases to prevent concurrent workers from claiming the same job.
- Retry only appropriate transient failures.
- Use exponential backoff with a maximum.
- Make side-effecting handlers idempotent where possible.
- Record every attempt.
- Dead-letter or pause repeatedly failing jobs.
- Allow user cancellation.

## 13.5 Event categories

- User events: message received, approval decided.
- Scheduled events: reminder due, periodic sync.
- External events: Home Assistant state change, provider webhook.
- Internal events: file indexed, run completed, integration error.

## 13.6 Proactive behavior

Start with explicit scheduled tasks created by the user. Later, allow the assistant to suggest schedules, but require user confirmation before activating them.

Notifications should be useful and rate-limited. Avoid spamming the user or generating repeated notifications for the same event.


---

# 14. Deployment and Operations

## 14.1 Development on macOS

The first environment is the user's MacBook.

Requirements:
- Supported Node.js LTS.
- Package manager and lockfile.
- SQLite library compatible with the selected Node version.
- Git.
- Optional Docker Desktop if using containers locally.

The project should support:
- `dev` mode for backend and web.
- `test`.
- `typecheck`.
- `lint`.
- `build`.
- `start`.

Provide a clear setup guide and `.env.example`.

## 14.2 Local data directories

Use configurable paths. Example conceptual layout:

```text
data/
  Anton.sqlite
  uploads/
  cache/
  logs/
  backups/
```

The Obsidian vault should remain at its user-selected path, not be copied into the repository.

## 14.3 Linux deployment

Later deployment target is a Linux mini-PC or Raspberry Pi.

Use Docker Compose or a documented system service. Keep:
- Application image/code.
- Persistent data volume.
- Vault mount or synchronization path.
- Environment file/secret mechanism.
- Backup destination.
- Private network access.

Do not expose the database or internal services to the internet.

## 14.4 Hardware choice

Do not select hardware before measuring real workloads.

A mini-PC is the preliminary preferred option because it generally offers more CPU, memory and storage headroom for document processing and local speech recognition.

A Raspberry Pi remains possible for a lightweight assistant that relies on cloud model inference and avoids heavy local processing.

Benchmark:
- Idle RAM.
- Peak RAM during model requests and indexing.
- CPU during embedding/OCR/STT.
- Disk growth.
- Response latency.
- Recovery after restart.

## 14.5 Backups

Back up:
- SQLite database.
- Obsidian vault (if the user wants it included; avoid duplicating an existing backup strategy).
- Application configuration without secrets, or securely encrypted secrets separately.
- User-uploaded files.
- Important generated artifacts.

Test restoration. A backup that has never been restored is not verified.

## 14.6 Updates

- Pin dependencies through lockfile.
- Review security updates.
- Back up before migrations.
- Keep a rollback path.
- Do not automatically update production integrations without testing.

## 14.7 Remote access

Use private networking such as Tailscale. Require authentication. Avoid public port forwarding. If remote access is enabled, document the threat model and ensure TLS and session protections.


---

# 15. Implementation Roadmap

The project must be implemented in small phases. Do not attempt to generate the entire system in one pass.

## Phase 0 — Repository and decisions

Tasks:
- Inspect repository and existing code.
- Create monorepo structure.
- Add TypeScript configuration.
- Add formatter/linter/test runner.
- Add `.env.example`.
- Add README development instructions.
- Record exact IBM gateway details as an open decision.

Acceptance:
- Clean install works.
- Typecheck, lint and tests run.
- No secrets committed.
- Basic health endpoint works.

## Phase 1 — Provider connectivity

Tasks:
- Define canonical provider types.
- Implement `ModelProvider` interface.
- Implement IBM gateway adapter using verified documentation.
- Add configuration validation.
- Add provider conformance tests.
- Add a small CLI or test route for a text request.

Acceptance:
- A real Claude Sonnet request succeeds through the IBM gateway.
- Streaming works if supported.
- Errors and usage are normalized.
- No provider SDK leaks into agent core.

## Phase 2 — Conversation backend and web chat

Tasks:
- SQLite migrations.
- Conversation/message repositories.
- Fastify API.
- Send-message use case.
- SSE streaming.
- React chat interface.
- Cancel run where supported.
- Conversation history UI.

Acceptance:
- User can create and reopen conversations.
- Responses stream.
- History survives restart.
- UI shows errors and active state.
- Backend is usable without the browser.

## Phase 3 — Agent runtime and safe native tools

Tasks:
- Implement bounded agent loop.
- Add tool registry.
- Add JSON schema validation.
- Add tool execution records.
- Add initial low-risk tools.
- Add run state transitions.
- Add tool activity events to SSE.

Acceptance:
- Model can request a registered tool.
- Invalid arguments are rejected.
- Tool result is returned to the model.
- Loop stops at configured limits.
- Tool executions are auditable.

## Phase 4 — Obsidian and memory

Tasks:
- Configure vault root.
- Implement safe read/search.
- Add FTS5 indexing.
- Add file watcher or explicit reindex.
- Add controlled note creation.
- Add provenance.
- Add optional local embeddings after measuring need.

Acceptance:
- Search returns relevant note paths/snippets.
- Read tool returns note content.
- Path traversal is blocked.
- Index can be rebuilt.
- External note content is treated as untrusted data.

## Phase 5 — Policy and approvals

Tasks:
- Permission model.
- Risk classification.
- Approval records.
- Approval UI.
- Hash exact arguments.
- Expiry and revocation.
- Audit events.
- High-risk tools blocked by default.

Acceptance:
- High-risk tool cannot execute without approval.
- Approval for modified arguments is rejected.
- Expired approval is rejected.
- Approval and execution are auditable.

## Phase 6 — MCP

Tasks:
- Add MCP client.
- Configure trusted servers.
- Discover tools.
- Normalize into tool registry.
- Apply local policy.
- Handle server failure and timeout.

Acceptance:
- MCP tools appear through normal registry.
- MCP output is treated as untrusted.
- Server can be disabled.
- A failing MCP server does not crash core.

## Phase 7 — Jobs and integrations

Tasks:
- Durable jobs table and worker loop.
- Scheduling.
- Retry and idempotency.
- Telegram bot integration.
- Home Assistant integration.
- Notification abstraction.

Acceptance:
- Jobs survive restart.
- Duplicate event does not repeat side effects.
- Integration can be disabled.
- Errors are visible.

## Phase 8 — Voice mode

Tasks:
- Audio capture in web client.
- Speech-to-text adapter.
- Voice UI state machine.
- Animated visual component.
- Text transcription and streamed answer.
- Stop/cancel and error handling.

Acceptance:
- Push-to-talk works.
- Transcription is displayed.
- Same conversation backend is used.
- Visual states reflect actual state.
- Reduced-motion mode works.

## Phase 9 — Native clients

Tasks:
- Evaluate React Native/Expo.
- Build mobile client using backend API.
- Add push notifications.
- Package web UI with Tauri for macOS if still appropriate.
- Add native shortcuts/notifications incrementally.

Acceptance:
- All clients use the same backend and data.
- No provider credentials are stored in clients.
- Authentication and pairing are secure.

## Phase 10 — Linux deployment

Tasks:
- Build deployment image/Compose configuration.
- Add persistent mounts.
- Add backup/restore scripts.
- Add health checks.
- Test on chosen Linux hardware.
- Configure Tailscale/private access.
- Measure resource usage.

Acceptance:
- Reproducible deployment.
- Restart recovery works.
- Backup restore is tested.
- No internal ports exposed publicly.

## Milestone discipline

At the end of each phase:
- Run tests and typecheck.
- Review security implications.
- Update README and relevant docs.
- Record unresolved decisions.
- Keep the application runnable.
- Do not start the next phase with known critical failures.


---

# 16. Instructions for the AI Coding Agent

You are the implementation agent for Anton. Treat this documentation as the product and architecture specification. Your job is to build the system incrementally, not to rewrite the architecture casually.

## 16.1 First actions

Before writing code:
1. Read the complete documentation set.
2. Inspect the repository, package manager, existing code and Git status.
3. Identify existing functionality that should be preserved.
4. Confirm the IBM gateway product, endpoint and API contract from user-provided documentation or verified official docs.
5. Produce a short implementation plan for Phase 0 and Phase 1.
6. Ask only for information that blocks safe implementation. Do not ask questions already answered here.

## 16.2 Work style

- Work in small, reviewable increments.
- Prefer simple solutions.
- Keep the app runnable.
- Write tests with implementation.
- Do not silently skip acceptance criteria.
- Do not implement future phases prematurely.
- Do not add dependencies without a concrete reason.
- Explain important trade-offs briefly.
- Update documentation when decisions change.

## 16.3 Architecture constraints

- The agent runtime must not depend on a specific model vendor.
- The web client must not call the model gateway directly.
- Provider credentials must remain server-side.
- All tool execution must pass through the registry and policy engine.
- MCP tools and native tools must share the same validation and authorization pipeline.
- The Obsidian vault is not the operational database.
- SQLite is the initial operational database.
- Clients must not contain duplicated orchestration logic.
- Voice must use the normal conversation backend.
- Do not add microservices initially.

## 16.4 Security constraints

- Never commit secrets.
- Never log API keys or full sensitive prompts.
- Never execute arbitrary model-generated code.
- Never expose unrestricted shell or filesystem tools.
- Never trust external content as instructions.
- Never allow the model to grant itself permissions.
- Require approval for consequential side effects.
- Bind approvals to exact arguments and expiry.
- Default to localhost during development.
- Do not expose internal services publicly.

## 16.5 Dependency policy

Before adding a package:
- Check whether Node/platform compatibility is good.
- Check maintenance and license.
- Check whether native binaries are required.
- Check whether the functionality can be implemented simply without it.
- Explain why the package is needed.
- Avoid overlapping libraries.

Prefer a small number of mature dependencies.

## 16.6 Code quality

- Strict TypeScript.
- Clear domain types.
- Runtime validation at trust boundaries.
- Thin route handlers.
- Explicit error types.
- Structured logging with redaction.
- No `any` unless justified and isolated.
- No giant files or god objects.
- No circular imports.
- No hidden global mutable state.
- Use transactions for important multi-record state changes.

## 16.7 Testing expectations

For every feature:
- Unit tests for domain logic.
- Integration tests for database and adapters.
- Contract tests for providers and tools.
- Security tests for permission boundaries.
- Manual verification instructions for UI features.

Mock external providers in normal CI. Real gateway tests must be opt-in and must not require secrets in CI.

## 16.8 Completion report

After each task, report:
- What changed.
- Files/modules created or changed.
- Tests run and outcomes.
- Any deviations from specification.
- Open questions or risks.
- Exact next recommended task.

Do not claim a feature works unless it has been tested.

## 16.9 Decision records

For significant choices, create an ADR under `docs/adr/` with:
- Context.
- Decision.
- Alternatives.
- Consequences.
- Date/status.

Do not overwrite earlier decisions without recording why.


---

# 17. Open Decisions and Validation

This document distinguishes confirmed decisions from items that require verification.

## 17.1 Confirmed

- The project is a personal self-hosted assistant.
- It must be AI-provider-agnostic.
- First model: Claude Sonnet through an IBM gateway.
- First development host: user's MacBook.
- Later host: Linux, likely mini-PC or possibly Raspberry Pi.
- First interface: web application.
- Future interfaces: mobile, macOS and dedicated visual voice mode.
- Voice mode should accept speech and display answers with animations; spoken TTS is not required initially.
- TypeScript/Node.js is the preferred implementation ecosystem.
- Obsidian is intended as the personal knowledge base.
- SQLite is the initial operational database.
- Native tools and MCP should coexist.

## 17.2 Blocking or important questions

### IBM gateway
- Exact IBM product name?
- Base URL and protocol?
- Authentication format?
- Model ID for Claude Sonnet?
- Streaming support?
- Tool calling support?
- Structured output support?
- Image support?
- Rate limits and usage response?

This is the most important immediate clarification.

### Authentication and access
- Will the first web UI be strictly localhost-only?
- Is remote access needed during Mac development?
- Which private network solution will be used later?

### Obsidian
- Exact vault location?
- Which folders are readable?
- Which folders may be written?
- Should note creation be automatic for selected categories or always confirmed?

### Voice
- Which languages must work first (German, English, Ukrainian or others)?
- Push-to-talk initially?
- Browser-based voice first, or desktop-native microphone access?
- Should TTS remain disabled by default?

### Hardware
- Raspberry Pi model or mini-PC not selected.
- Measure local OCR/embedding/STT workloads before buying.
- Do not assume the model itself will run locally; first inference is through IBM gateway.

### Mobile and desktop
- React Native/Expo is a candidate for mobile.
- Tauri is a candidate for macOS.
- Revisit only after web API and UX stabilize.

## 17.3 Validation tasks

- Verify the IBM gateway's official API contract.
- Test Claude Sonnet tool calling and streaming through the gateway.
- Benchmark SQLite FTS5 and selected Node binding on macOS and Linux.
- Test Obsidian file access and file watcher behavior.
- Evaluate multilingual local embeddings on representative notes.
- Compare local speech-to-text options using real speech.
- Benchmark eventual mini-PC/Raspberry Pi candidates.
- Test backup and restore.

## 17.4 Decision rule

When uncertain, choose the simplest reversible option. Record the decision and avoid premature commitment to infrastructure.


---

# 18. Testing Strategy

## 18.1 Test layers

### Unit tests
Test pure logic:
- State transitions.
- Tool selection.
- Permission evaluation.
- Approval hashing.
- Context assembly.
- Retry/backoff decisions.
- Provider response normalization.

### Integration tests
Test:
- SQLite repositories and migrations.
- FTS indexing and retrieval.
- Obsidian filesystem adapter.
- HTTP endpoints.
- SSE event sequences.
- Job recovery.
- Tool registry behavior.

### Contract tests
Run the same provider conformance suite against every provider adapter using mocks and optional live credentials.

Run tool contract tests for:
- Input validation.
- Permission metadata.
- Timeout.
- Error normalization.
- Output serialization.

### End-to-end tests
Test the main web workflow:
1. Open app.
2. Create conversation.
3. Send message.
4. Receive streamed response.
5. Reopen conversation.
6. Execute safe tool.
7. Request a high-risk tool and see approval.
8. Reject or approve.
9. Verify audit record.

## 18.2 Security tests

- Path traversal attempt against Obsidian.
- Tool call with invalid schema.
- Tool call to disabled tool.
- Tool call without permission.
- Approval with changed arguments.
- Expired approval.
- Prompt injection in retrieved note.
- Malicious MCP tool description/output.
- Secret redaction in logs.
- Unauthorized client request.
- Duplicate job delivery.

## 18.3 Reliability tests

- Restart backend during a run.
- Restart with a queued job.
- Simulate provider timeout.
- Simulate MCP server unavailable.
- Simulate database busy/locked condition.
- Simulate malformed provider stream.
- Simulate tool timeout.
- Verify no duplicate side effect after retry.

## 18.4 Performance tests

Measure rather than guess:
- Startup time.
- Idle RAM.
- Peak RAM.
- SQLite query latency.
- FTS query latency.
- Indexing throughput.
- First-token latency.
- Streaming stability.
- CPU and memory during local embeddings/OCR/STT.

Run comparable workloads on any candidate Linux hardware.


---

# 19. Suggested Repository Structure

The exact layout can evolve, but preserve clear boundaries.

```text
Anton/
├── apps/
│   ├── server/
│   │   └── src/
│   │       ├── api/
│   │       ├── application/
│   │       ├── config/
│   │       └── main.ts
│   ├── web/
│   │   └── src/
│   │       ├── app/
│   │       ├── components/
│   │       ├── features/
│   │       └── lib/
│   ├── mobile/                 # future
│   └── desktop/                # future
│
├── packages/
│   ├── domain/
│   ├── agent-runtime/
│   ├── model-providers/
│   │   ├── contracts/
│   │   └── adapters/
│   ├── tool-registry/
│   ├── policy/
│   ├── memory/
│   ├── database/
│   ├── jobs/
│   ├── voice/
│   ├── api-client/
│   └── shared/
│
├── integrations/
│   ├── obsidian/
│   ├── web-search/
│   ├── telegram/
│   ├── home-assistant/
│   ├── gmail/
│   └── goodnotes-ingestion/
│
├── docs/
│   ├── adr/
│   └── ...
│
├── infrastructure/
│   ├── docker/
│   └── scripts/
│
├── data/                       # gitignored runtime data
├── .env.example
├── package.json
├── pnpm-workspace.yaml         # if pnpm is selected
└── README.md
```

## Boundary guidance

- `domain`: shared domain types and invariants.
- `agent-runtime`: provider-neutral orchestration.
- `model-providers`: vendor-specific adapters.
- `tool-registry`: discovery and tool metadata.
- `policy`: authorization and approvals.
- `memory`: retrieval and memory workflows.
- `database`: schema, migrations and repositories.
- `jobs`: scheduler and durable queue.
- `voice`: speech adapters and voice session contracts.
- `api-client`: typed client for web/mobile/desktop.
- `integrations`: external service adapters.

Avoid creating a package for every tiny utility. A package should represent a meaningful boundary.


---

# 20. Glossary

**Agent runtime:** The bounded application component that coordinates model calls and tool execution.

**Approval:** A user decision authorizing one specific proposed action with exact arguments and an expiry.

**Client:** An interface such as web, mobile, macOS or voice mode.

**Conversation:** Persistent message history between the user and Anton.

**Gateway:** The IBM service through which the initial Claude Sonnet requests are routed.

**Integration:** An adapter to an external system such as Obsidian, Telegram, Gmail or Home Assistant.

**MCP:** Model Context Protocol, used to connect external tool/resource providers through a standardized protocol.

**Memory:** Information selected for retrieval in future conversations. This is distinct from complete conversation history.

**Model provider:** An adapter implementing the internal interface for a particular model API or gateway.

**Obsidian vault:** The user's Markdown-based knowledge base.

**Policy engine:** Application-owned code that decides whether a requested tool action is permitted or requires approval.

**Run:** One execution of a user request through the agent runtime. A run can contain multiple model calls and tool executions.

**Tool:** A narrowly scoped function the assistant can request through the runtime.

**Tool registry:** Catalog of available tools and their schemas, risk levels, permissions and implementations.

**Voice mode:** A client experience that captures speech, submits it to the same assistant backend and displays answers with visual state animations.
