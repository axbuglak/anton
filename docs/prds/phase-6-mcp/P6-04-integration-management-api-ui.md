# P6-04 — Integration management API and UI

**Phase:** 6 · **Depends on:** P6-03 · **Size:** M

## Goal
The user can see, enable and disable integrations and individual tools. This delivers NFR-007 ("disable integrations").

## Scope
- Migration: `integration_accounts` (spec §12.2), with metadata that never holds raw secrets.
- API: `GET /api/v1/integrations`, `POST /api/v1/integrations/:id/enable`, `POST /api/v1/integrations/:id/disable` (spec §10.3). Add per-tool enable and disable.
- Settings UI: integration list (native, Obsidian, web search, MCP servers) with status, health, last error, tool list, and toggles. A review banner for MCP servers whose tool list changed.
- Disabling takes effect for runs already in progress at the next tool call.
- Audit events for every change.

## Out of scope
Adding a new MCP server through the UI (config stays file-based for now, to keep trust decisions deliberate).

## Design
- One `IntegrationRegistry` aggregates state from native and MCP sources behind a common status interface. P7-06 later formalizes the contract for new integrations.

## Tasks
- [ ] Migration, service, routes.
- [ ] Settings UI with component tests.
- [ ] Tests: disable hides the tools from discovery, a disabled tool called by the model is rejected.

## Acceptance criteria
- Toggles work and persist across restarts.
- Health and errors are visible.
- Changes appear in the audit log.

## Verification
Disable the Obsidian integration, ask a vault question, and confirm the tool is unavailable and the model says so.

Spec refs: NFR-007, §8.8, §10.3, §10.5.
