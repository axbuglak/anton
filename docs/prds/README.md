# Anton — PRD Index

Start with [00-target-architecture.md](00-target-architecture.md) for the target layout and dependency rules.

Step-by-step build plan derived from `SPECIFICATION.md` (roadmap §15). Each PRD is one small, verifiable slice. `main` must stay runnable after every PRD.

## How to use

1. Work PRDs in ID order unless the dependency line says otherwise.
2. One PRD = one branch/PR. Do not start the next PRD with failing tests.
3. At the end of each phase run the milestone checklist (spec §15 "Milestone discipline"): tests, typecheck, security review, docs update, open decisions recorded.
4. After each PRD report: what changed, files touched, tests run, deviations, risks, next task (spec §16.8).
5. Record significant decisions as ADRs in `docs/adr/` (spec §16.9).

Size: **S** ≈ half a day, **M** ≈ 1–2 days, **L** ≈ 3+ days (consider splitting).

## Blocked on the user

| PRD | Needs |
|---|---|
| P1-07 gate | A live run with a dedicated low-budget gateway key, following [live-checks.md](../live-checks.md). Phase 2 does not wait for it (it runs on the fake provider) |
| P4-01 | Only the vault path. Folder policy is decided: read all except excluded folders, write only to `Anton/` |
| P4-10 | A Brave Search API key. Provider is decided: Brave (not Google) |
| P8-03 | Sample recordings. Languages are decided: German, English, Russian, Ukrainian |

## Phase 0 — Foundation
| ID | Title | Size |
|---|---|---|
| [P0-01](phase-0-foundation/P0-01-monorepo-and-tooling.md) | Monorepo and tooling | M |
| [P0-02](phase-0-foundation/P0-02-config-and-logging.md) | Config validation and structured logging | S |
| [P0-03](phase-0-foundation/P0-03-server-skeleton-and-health.md) | Server skeleton and health endpoint | S |
| [P0-04](phase-0-foundation/P0-04-docs-and-adr-bootstrap.md) | Docs split and ADR bootstrap | S |

## Phase 1 — Provider connectivity
| ID | Title | Size |
|---|---|---|
| [P1-01](phase-1-provider/P1-01-provider-contract-and-canonical-types.md) | Provider contract and canonical types | M |
| [P1-02](phase-1-provider/P1-02-fake-provider-and-conformance-suite.md) | Fake provider and conformance suite | M |
| [P1-03](phase-1-provider/P1-03-gateway-discovery.md) | IBM gateway discovery (done) | S |
| [P1-04](phase-1-provider/P1-04-gateway-adapter-text-and-errors.md) | Gateway adapter: text and errors (done) | M |
| [P1-05](phase-1-provider/P1-05-gateway-streaming-and-cancellation.md) | Gateway adapter: streaming and cancellation (done) | M |
| [P1-06](phase-1-provider/P1-06-gateway-tool-calling-and-usage.md) | Gateway adapter: tool calling and usage (done, mock only; stream usage and the live check move to P1-07) | M |
| [P1-07](phase-1-provider/P1-07-provider-smoke-cli-and-live-tests.md) | Smoke CLI and opt-in live tests (tooling done; phase 1 gate pending the user's live run) | S |

## Phase 2 — Conversation backend and web chat
| ID | Title | Size |
|---|---|---|
| [P2-01](phase-2-chat/P2-01-database-foundation.md) | SQLite foundation and migrations (done) | M |
| [P2-02](phase-2-chat/P2-02-conversation-and-message-repositories.md) | Conversation and message repositories (done) | M |
| [P2-03](phase-2-chat/P2-03-event-bus-and-sse-contract.md) | Event bus and SSE contract (done) | M |
| [P2-04](phase-2-chat/P2-04-send-message-use-case.md) | Send-message use case (no tools) (done) | M |
| [P2-05](phase-2-chat/P2-05-conversation-api.md) | Conversation HTTP API and cancel (done) | M |
| [P2-06](phase-2-chat/P2-06-web-scaffold-and-api-client.md) | Web scaffold and typed API client (done except browser check) | M |
| [P2-07](phase-2-chat/P2-07-chat-ui-streaming.md) | Chat UI with streaming (done except browser check) | M |
| [P2-08](phase-2-chat/P2-08-conversation-history-ui.md) | Conversation history UI and status states (done except browser check) | S |

## Phase 3 — Agent runtime and safe native tools
| ID | Title | Size |
|---|---|---|
| [P3-01](phase-3-agent-runtime/P3-01-run-state-machine.md) | Durable run state machine (done except the manual kill-the-server check) | M |
| [P3-02](phase-3-agent-runtime/P3-02-tool-definition-and-registry.md) | Tool definition and registry (done) | M |
| [P3-03](phase-3-agent-runtime/P3-03-tool-execution-pipeline.md) | Tool execution pipeline (done) | M |
| [P3-04](phase-3-agent-runtime/P3-04-bounded-agent-loop.md) | Bounded agent loop (done, mock and fake only) | L |
| [P3-05](phase-3-agent-runtime/P3-05-context-builder.md) | Context builder (done, mock and fake only) | M |
| [P3-06](phase-3-agent-runtime/P3-06-tool-discovery.md) | Deterministic tool discovery (done, mock and fake only) | S |
| [P3-07](phase-3-agent-runtime/P3-07-first-native-tools.md) | First native tools (done, mock and fake only) | S |
| [P3-08](phase-3-agent-runtime/P3-08-tool-activity-ui.md) | Tool activity in the UI (done, jsdom and fake only; manual browser check pending) | S |

## Phase 4 — Obsidian and memory
| ID | Title | Size |
|---|---|---|
| [P4-01](phase-4-memory/P4-01-vault-access-and-safe-paths.md) | Vault access and safe paths (done, generated-vault tests only; real vault path pending) | M |
| [P4-02](phase-4-memory/P4-02-note-parsing-and-chunking.md) | Note parsing and chunking (done, synthetic fixtures only; real-vault chunk check pending) | M |
| [P4-03](phase-4-memory/P4-03-fts5-index-and-rebuild.md) | FTS5 index and rebuild (done, generated-vault verified only; real-vault queries pending) | M |
| [P4-04](phase-4-memory/P4-04-vault-watcher-incremental-indexing.md) | Watcher and incremental indexing (done, generated-vault and temp-filesystem verified on macOS only; real Obsidian edit check pending) | M |
| [P4-05](phase-4-memory/P4-05-obsidian-read-search-tools.md) | Obsidian search/read tools (done, fake provider and generated vault verified only; real vault and gateway check pending) | S |
| [P4-06](phase-4-memory/P4-06-controlled-note-creation.md) | Controlled note creation (done, generated vault verified only; disabled by default and unable to run until P5-01) | M |
| [P4-07](phase-4-memory/P4-07-memory-records-and-provenance.md) | Memory records, provenance, review queue (done, temp SQLite and fake provider verified only; memory.remember is opt-in and unable to run until P5-01) | M |
| [P4-08](phase-4-memory/P4-08-retrieval-into-context.md) | Retrieval into agent context (done, fake provider, generated vault and synthetic eval verified only; real-gateway check and UI toggle pending) | M |
| [P4-09](phase-4-memory/P4-09-memory-browser-ui.md) | Memory/knowledge browser UI (done, jsdom verified only; manual browser check, retrieval toggle control and chips after reload pending) | S |
| [P4-10](phase-4-memory/P4-10-web-search-tool.md) | Web search tool (untrusted output) (not done: needs the Brave API key and the provider choice) | M |
| [P4-11](phase-4-memory/P4-11-semantic-search-embeddings.md) | Semantic search (measure first) (not done: a decision after measuring keyword search on the real vault) | L |

## Phase 5 — Policy and approvals
| ID | Title | Size |
|---|---|---|
| [P5-01](phase-5-policy/P5-01-permission-and-risk-policy.md) | Permission model and risk policy (done, unit, integration and fake-provider verified only; `require_approval` is a hard stop until P5-03, so the default install still cannot write notes or save memories) | M |
| [P5-02](phase-5-policy/P5-02-approval-records-and-hashing.md) | Approval records and argument hashing (done, unit, contract, migration, two-connection concurrency and temp SQLite verified only; the service has no caller yet, so `require_approval` is still a hard stop until P5-03) | M |
| [P5-03](phase-5-policy/P5-03-run-pause-and-resume.md) | Run pause and resume on approval (done, unit, integration and fake-provider verified only, with a real restart over a temp SQLite file; there is no approval API or UI until P5-04, so a decision is only possible through the `decideApproval` use case, and the real gateway has never paused a run) | M |
| [P5-04](phase-5-policy/P5-04-approval-api-and-ui.md) | Approval API and UI (done, fake provider, generated vault, temp SQLite and jsdom verified only; the real gateway and a real browser have not decided an approval, and there is no audit trail until P5-05 or auth until P5-06) | M |
| [P5-05](phase-5-policy/P5-05-audit-events.md) | Audit events (done, fake provider, generated vault, temp SQLite and jsdom verified only; append-only table, strict per-event metadata, `GET /api/v1/audit` and a read-only `/audit` view; no `settings.changed` emit point exists yet) | S |
| [P5-06](phase-5-policy/P5-06-client-auth-and-sessions.md) | Client auth and sessions (done, fake provider, temp SQLite and jsdom verified only; a real browser pairing, a phone over Tailscale and HTTPS in front are pending, see live checks) | M |
| [P5-07](phase-5-policy/P5-07-security-test-suite.md) | Security test suite (done, fake provider, generated vaults, temp SQLite and an in-process HTTP app verified only; `pnpm test:security`, the required-cases manifest and `docs/security-review-phase-5.md`. Phase 5 gate: automated suite green; pending the user: a real-gateway approval round trip, the browser walkthrough, the kill-the-server check and phone pairing over Tailscale, see live checks) | M |

## Phase 6 — MCP
| ID | Title | Size |
|---|---|---|
| [P6-01](phase-6-mcp/P6-01-mcp-client-and-config.md) | MCP client and server config | M |
| [P6-02](phase-6-mcp/P6-02-mcp-tools-in-registry.md) | MCP tools in the registry | M |
| [P6-03](phase-6-mcp/P6-03-mcp-trust-and-failure-isolation.md) | MCP trust and failure isolation | M |
| [P6-04](phase-6-mcp/P6-04-integration-management-api-ui.md) | Integration management API and UI | M |

## Phase 7 — Jobs and integrations
| ID | Title | Size |
|---|---|---|
| [P7-01](phase-7-jobs/P7-01-durable-job-queue.md) | Durable job queue | M |
| [P7-02](phase-7-jobs/P7-02-scheduling-and-recurring-jobs.md) | Scheduling and recurring jobs | M |
| [P7-03](phase-7-jobs/P7-03-retry-backoff-idempotency.md) | Retry, backoff, idempotency | M |
| [P7-04](phase-7-jobs/P7-04-event-dispatcher.md) | Event dispatcher | S |
| [P7-05](phase-7-jobs/P7-05-notification-abstraction.md) | Notification abstraction | S |
| [P7-06](phase-7-jobs/P7-06-integration-contract-and-health.md) | Integration contract and health | S |
| [P7-07](phase-7-jobs/P7-07-telegram-integration.md) | Telegram integration | L |
| [P7-08](phase-7-jobs/P7-08-home-assistant-integration.md) | Home Assistant integration | L |
| [P7-09](phase-7-jobs/P7-09-jobs-dashboard-ui.md) | Jobs dashboard UI | S |
| [P7-10](phase-7-jobs/P7-10-future-integrations-backlog.md) | Gmail / Goodnotes / marketplaces backlog | — |

## Phase 8 — Voice mode
| ID | Title | Size |
|---|---|---|
| [P8-01](phase-8-voice/P8-01-voice-state-machine.md) | Voice state machine | S |
| [P8-02](phase-8-voice/P8-02-push-to-talk-audio-capture.md) | Push-to-talk audio capture | M |
| [P8-03](phase-8-voice/P8-03-stt-provider-and-evaluation.md) | STT provider interface and evaluation | M |
| [P8-04](phase-8-voice/P8-04-transcription-endpoint.md) | Transcription endpoint | S |
| [P8-05](phase-8-voice/P8-05-animated-orb-component.md) | Animated orb component | M |
| [P8-06](phase-8-voice/P8-06-voice-mode-screen.md) | Voice mode screen | M |

## Phase 9 — Native clients
| ID | Title | Size |
|---|---|---|
| [P9-01](phase-9-native-clients/P9-01-mobile-evaluation-adr.md) | Mobile evaluation ADR | S |
| [P9-02](phase-9-native-clients/P9-02-mobile-client-mvp.md) | Mobile client MVP | L |
| [P9-03](phase-9-native-clients/P9-03-push-notifications.md) | Push notifications | M |
| [P9-04](phase-9-native-clients/P9-04-macos-desktop-shell.md) | macOS desktop shell | M |

## Phase 10 — Linux deployment
| ID | Title | Size |
|---|---|---|
| [P10-01](phase-10-deployment/P10-01-docker-image-and-compose.md) | Docker image and Compose | M |
| [P10-02](phase-10-deployment/P10-02-backup-and-restore.md) | Backup and restore | M |
| [P10-03](phase-10-deployment/P10-03-health-recovery-and-observability.md) | Health, recovery, observability | M |
| [P10-04](phase-10-deployment/P10-04-private-remote-access.md) | Private remote access | M |
| [P10-05](phase-10-deployment/P10-05-hardware-benchmarking.md) | Hardware benchmarking | M |

## Dependency overview

```text
P0 ──► P1 (provider) ──► P2 (chat) ──► P3 (agent+tools) ──► P4 (memory)
                                              │                 │
                                              └────► P5 (policy/approvals) ◄─┘
                                                        │
                                              P6 (MCP) ─┤
                                              P7 (jobs/integrations)
                                              P8 (voice)  ← needs P2, P3
                                              P9 (native) ← needs P5-06 auth
                                              P10 (deploy) ← needs P5-06 auth
```

Notes:
- P2 and P3 can run against the fake provider (P1-02), which does not need the gateway.
- P4 note **creation** (P4-06) is only medium-risk-safe once P5 exists; until then it is restricted to a configured folder and flagged for approval in P5-01.
- P5-06 (auth) is mandatory before any non-localhost access (P9, P10-04).
