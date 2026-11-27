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

