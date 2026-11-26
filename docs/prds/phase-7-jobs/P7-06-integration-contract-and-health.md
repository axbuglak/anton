# P7-06 — Integration contract and health

**Phase:** 7 · **Depends on:** P6-04 · **Size:** S

## Goal
A single contract every integration implements, so Telegram, Home Assistant and later ones plug in the same way.

## Scope
Formalize spec §8.8 as an `Integration` interface:
- ID, display name, configuration schema (Zod), `start()` and `stop()`, `healthCheck()`.
- Tool registrations (through the registry), optional event subscriptions, optional sync cursors (the `sync_cursors` table, spec §12.2), declared permissions.
- Clear disable behavior: stop listeners, unregister tools, keep data.
- Retrofit Obsidian, web search and MCP onto the contract without behavior changes.
- Health feeds the tool discovery filter (P3-06) and the settings UI.
- Contract test suite that every integration runs: config validation, health, disable and re-enable, tools carry permissions and risk, a mocked-API test is present.

## Out of scope
New integrations (P7-07, P7-08).

## Design
- **Template Method** in a small `BaseIntegration` only if shared lifecycle code appears in at least two integrations. Otherwise use plain composition.

## Tasks
- [ ] Interface, registry updates, contract test suite.
- [ ] Retrofit existing integrations.
- [ ] Update `docs/08_TOOLS_AND_MCP.md` with the integration guide.

## Acceptance criteria
- All existing integrations pass the contract suite.
- Disabling any integration stops its activity and hides its tools.

## Verification
Run the contract suite, and toggle each integration in the UI.

Spec refs: §8.8, NFR-007.
