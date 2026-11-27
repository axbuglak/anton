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

