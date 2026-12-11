# Architecture decision records

Significant decisions and deviations from the specification are recorded here (spec §16.9). Use [the template](0000-template.md). Earlier decisions are never overwritten: a later ADR supersedes them and the old one's status says so.

The project's searchable memory of decisions is the OKF bundle in `knowledge/`. ADRs are the human-readable record, and each ADR with lasting effect has a matching OKF decision.

| ADR                                                                  | Title                                                   | Status   | Date       |
| -------------------------------------------------------------------- | ------------------------------------------------------- | -------- | ---------- |
| [0001](0001-tooling.md)                                              | Monorepo tooling                                        | Accepted | 2026-11-27 |
| [0002](0002-docs-split.md)                                           | Split the specification into docs/                      | Accepted | 2026-11-27 |
| [0003](0003-log-sanitizer.md)                                        | Sanitize the final log line                             | Accepted | 2026-11-27 |
| [0004](0004-retire-spec-rebuild-check.md)                            | Retire the exact-rebuild check of the specification     | Accepted | 2026-11-30 |
| [0005](0005-provider-contract.md)                                    | Provider contract and workspace package resolution      | Accepted | 2026-11-30 |
| [0006](0006-conformance-suite-and-fake-provider.md)                  | Conformance suite and fake provider                     | Accepted | 2026-11-30 |
| [0007](0007-ibm-gateway-contract.md)                                 | IBM gateway contract                                    | Accepted | 2026-12-01 |
| [0008](0008-ibm-gateway-adapter-text-and-errors.md)                  | IBM gateway adapter, text and errors                    | Accepted | 2026-12-02 |
| [0009](0009-ibm-gateway-streaming-and-cancellation.md)               | IBM gateway adapter, streaming and cancellation         | Accepted | 2026-12-02 |
| [0010](0010-ibm-gateway-tool-calling-and-structured-output.md)       | IBM gateway adapter, tool calling and structured output | Accepted | 2026-12-02 |
| [0011](0011-provider-smoke-cli-and-live-tests.md)                    | Provider smoke CLI and opt-in live tests                | Accepted | 2026-12-02 |
| [0012](0012-sqlite-foundation.md)                                    | SQLite foundation on node:sqlite                        | Accepted | 2026-12-02 |
| [0013](0013-chat-repositories.md)                                    | Chat repositories                                       | Accepted | 2026-12-02 |
| [0014](0014-event-contract-and-sse-transport.md)                     | Event contract and SSE transport                        | Accepted | 2026-12-02 |
| [0015](0015-send-message-use-case-and-run-lifecycle.md)              | Send-message use case and run lifecycle                 | Accepted | 2026-12-02 |
| [0016](0016-conversation-http-api.md)                                | Conversation HTTP API, access policy and dev fake model | Accepted | 2026-12-02 |
| [0017](0017-web-client-and-api-client.md)                            | Web client scaffold and typed API client                | Accepted | 2026-12-02 |
| [0018](0018-chat-ui-run-state-and-markdown-rendering.md)             | Chat UI, run state and Markdown rendering               | Accepted | 2026-12-02 |
| [0019](0019-conversation-navigation-and-history-ui.md)               | Conversation navigation and history UI                  | Accepted | 2026-12-03 |
| [0020](0020-durable-run-state-machine-and-startup-reconciliation.md) | Durable run state machine and startup reconciliation    | Accepted | 2026-12-03 |
| [0021](0021-tool-definition-and-registry.md)                         | Tool definition and registry                            | Accepted | 2026-12-03 |
| [0022](0022-tool-execution-pipeline.md)                              | Tool execution pipeline                                 | Accepted | 2026-12-03 |
| [0023](0023-bounded-agent-loop.md)                                   | Bounded agent loop                                      | Accepted | 2026-12-03 |
| [0024](0024-context-builder.md)                                      | Context builder, system prompt and request redaction    | Accepted | 2026-12-03 |
| [0025](0025-tool-discovery.md)                                       | Deterministic tool discovery                            | Accepted | 2026-12-04 |
| [0026](0026-first-native-tools.md)                                   | First native tools and the tool contract helper         | Accepted | 2026-12-07 |
| [0027](0027-tool-activity-ui.md)                                     | Tool activity in the UI                                 | Accepted | 2026-12-07 |
| [0028](0028-vault-access-and-safe-paths.md)                          | Vault access and safe paths                             | Accepted | 2026-12-08 |
| [0029](0029-note-parsing-and-chunking.md)                            | Note parsing and chunking                               | Accepted | 2026-12-08 |
| [0030](0030-fts5-index-and-memory-package.md)                        | FTS5 index and the memory package                       | Accepted | 2026-12-08 |
| [0031](0031-vault-watcher-and-status.md)                             | Vault watcher, catch-up scan and index status           | Accepted | 2026-12-08 |
| [0032](0032-obsidian-search-and-read-tools.md)                       | Obsidian search and read tools                          | Accepted | 2026-12-09 |
| [0033](0033-controlled-note-creation.md)                             | Controlled note creation                                | Accepted | 2026-12-09 |
| [0034](0034-memory-records-and-provenance.md)                        | Memory records, provenance and the review queue         | Accepted | 2026-12-09 |
| [0035](0035-retrieval-into-context.md)                               | Retrieval into the agent context                        | Accepted | 2026-12-09 |
| [0036](0036-memory-browser-ui.md)                                    | Memory and knowledge browser UI                         | Accepted | 2026-12-09 |
| [0037](0037-policy-engine.md)                                        | Policy engine, reason codes and the approval hard stop  | Accepted | 2026-12-09 |
| [0038](0038-approval-records-and-hashing.md)                         | Approval records, canonical hashing and single use      | Accepted | 2026-12-09 |
| [0039](0039-run-pause-and-resume.md)                                 | Run pause and resume on approval                        | Accepted | 2026-12-10 |
| [0040](0040-approval-api-and-ui.md)                                  | Approval API and UI                                     | Accepted | 2026-12-10 |
| [0041](0041-audit-events.md)                                         | Audit events                                            | Accepted | 2026-12-10 |
| [0042](0042-client-auth-and-sessions.md)                             | Client authentication and sessions                      | Accepted | 2026-12-10 |
| [0043](0043-security-test-suite.md)                                  | Security test suite and its required-cases manifest     | Accepted | 2026-12-10 |
| [0044](0044-mcp-client-and-server-config.md)                         | MCP client, SDK choice and server configuration         | Accepted | 2026-12-10 |
| [0044](0044-mcp-client-and-server-config.md)                         | MCP client, SDK choice and server configuration         | Accepted | 2026-12-10 |
| [0045](0045-mcp-tools-in-the-registry.md)                            | MCP tools in the registry                               | Accepted | 2026-12-10 |
| [0046](0046-mcp-trust-and-failure-isolation.md)                      | MCP trust, pinning and failure isolation                | Accepted | 2026-12-10 |
| [0047](0047-integration-management-api-and-ui.md)                    | Integration management API and UI                       | Accepted | 2026-12-11 |
| [0050](0050-durable-job-queue.md)                                    | Durable job queue                                       | Accepted | 2026-12-10 |
| [0051](0051-job-retry-backoff-idempotency.md)                        | Job retry, backoff and idempotency                      | Accepted | 2026-12-10 |
| [0052](0052-event-dispatcher.md)                                     | Event dispatcher with bounded external dedupe           | Accepted | 2026-12-10 |
| [0053](0053-schedules-and-reminders.md)                              | Schedules and reminders                                 | Accepted | 2026-12-10 |
| [0054](0054-notification-abstraction.md)                             | Notification abstraction                                | Accepted | 2026-12-10 |
| [0055](0055-web-push-notifications.md)                               | Web Push notifications                                  | Accepted | 2026-12-11 |
| [0056](0056-integration-contract-and-health.md)                      | Integration contract and health                         | Accepted | 2026-12-11 |
| [0057](0057-telegram-integration.md)                                 | Telegram integration                                    | Accepted | 2026-12-11 |
| [0058](0058-home-assistant-integration.md)                           | Home Assistant integration                              | Accepted | 2026-12-11 |
| [0060](0060-production-image-and-web-serving.md)                     | Production image, Compose and serving the web UI        | Accepted | 2026-12-10 |
| [0061](0061-backup-and-restore.md)                                   | Backup and restore with a manifest                      | Accepted | 2026-12-10 |
| [0062](0062-private-remote-access-tailscale.md)                      | Private remote access through Tailscale                 | Proposed | 2026-12-10 |
| [0063](0063-hardware-benchmarking-and-recommendation.md)             | Host benchmark script and hardware recommendation       | Proposed | 2026-12-10 |
| [0064](0064-health-readiness-and-observability.md)                   | Health, readiness, system status and the recovery drill | Accepted | 2026-12-11 |
| [0066](0066-web-search-provider-and-tool.md)                         | Web search provider interface and the Brave adapter     | Accepted | 2026-12-10 |
| [0067](0067-web-search-limits-and-privacy.md)                        | Web search limits, privacy and failure behaviour        | Accepted | 2026-12-10 |
| [0070](0070-mobile-and-macos-client-stack.md)                        | Mobile and macOS client stack                           | Accepted | 2026-12-10 |
| [0071](0071-pwa-static-files-served-by-the-backend.md)               | PWA static files served by the backend                  | Accepted | 2026-12-10 |
| [0072](0072-desktop-shell-security-configuration.md)                 | Desktop shell security configuration                    | Accepted | 2026-12-10 |
| [0059](0059-jobs-dashboard-api-and-ui.md)                            | Jobs dashboard API and UI                               | Accepted | 2026-12-11 |
