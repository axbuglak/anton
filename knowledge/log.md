## 2026-12-11
* **Update** [2026-12-11T08:35:14Z]: Updated concept `decisions/voice-mode-scope.md`. — Phase 8 voice deferred by user decision
* **Creation** [2026-12-11T08:35:01Z]: Documented concept `decisions/phases-6-to-10-integrations-and-deployment.md` (Phases 6 to 10: MCP, jobs, integrations, native clients and deployment); set stale_after 2027-03-11. — Record the outcome and the open decisions of Phases 6, 7, 9 and 10

## 2026-12-10
* **Creation** [2026-12-10T12:27:20Z]: Documented concept `decisions/security-test-suite.md` (Security test suite (P5-07)).
* **Creation** [2026-12-10T11:34:28Z]: Documented concept `decisions/client-auth-and-sessions.md` (Client authentication and sessions (P5-06)). — P5-06 client auth
* **Creation** [2026-12-10T10:09:49Z]: Documented concept `decisions/audit-events.md` (Audit events (P5-05)). — P5-05 audit events
* **Creation** [2026-12-10T09:19:23Z]: Documented concept `decisions/approval-api-and-ui.md` (Approval API and UI (P5-04)).
* **Update** [2026-12-10T08:10:59Z]: Updated concept `decisions/approval-records-and-hashing.md`. — Link ADR-0039: the open P5-03 items are done
* **Creation** [2026-12-10T08:08:54Z]: Documented concept `decisions/run-pause-and-resume.md` (Run pause and resume on approval (P5-03)). — Record ADR-0039

## 2026-12-09
* **Update** [2026-12-09T13:21:10Z]: Updated concept `decisions/approval-records-and-hashing.md`. — P5-02 review fixes
* **Creation** [2026-12-09T13:03:03Z]: Documented concept `decisions/approval-records-and-hashing.md` (Approval records and argument hashing (P5-02)). — P5-02 approval records, ADR-0038
* **Creation** [2026-12-09T14:00:00Z]: Documented concept `decisions/policy-engine.md` (Policy engine and approval hard stop (P5-01)). — P5-01 done: pure policy engine, reason codes on tool_executions, require_approval as a hard stop until P5-03
* **Update** [2026-12-09T14:00:00Z]: Updated concept `architecture/tool-execution-pipeline.md`. — The stub policy gate is replaced by the injected policy engine

## 2026-12-04
* **Update** [2026-12-04T18:49:12Z]: Updated concept `plan/prd-roadmap.md`. — P3-06 done (mock and fake only); P3-07 is next
* **Relate** [2026-12-04T18:48:41Z]: Linked `plan/prd-roadmap.md` to `decisions/tool-discovery.md` (P3-06 is done (mock and fake only); P3-07 is next.).
* **Relate** [2026-12-04T18:48:41Z]: Linked `decisions/tool-discovery.md` to `plan/prd-roadmap.md` (P3-06 is done (mock and fake only); P3-07 is next.).
* **Relate** [2026-12-04T18:48:40Z]: Linked `decisions/tool-discovery.md` to `decisions/context-builder.md` (The offered tool definitions are priced as fixed context cost.).
* **Relate** [2026-12-04T18:48:40Z]: Linked `decisions/tool-discovery.md` to `decisions/bounded-agent-loop.md` (The loop calls the selector each round and ends the run's discovery state.).
* **Relate** [2026-12-04T18:48:40Z]: Linked `decisions/tool-discovery.md` to `decisions/tool-definition-and-registry.md` (Reuses the registry search and tokenize; ToolContext stays at five fields.).
* **Relate** [2026-12-04T18:48:40Z]: Linked `architecture/agent-loop.md` to `decisions/tool-discovery.md` (Which tools the loop offers each round (P3-06, ADR-0025).).
* **Relate** [2026-12-04T18:48:40Z]: Linked `architecture/agent-loop.md` to `decisions/bounded-agent-loop.md` (The decision record of the implemented loop, limits and limit stop (P3-04, ADR-0023).).
* **Relate** [2026-12-04T18:48:40Z]: Linked `architecture/agent-loop.md` to `decisions/provider-agnostic-models.md` (calls models only through the ModelProvider contract).
* **Relate** [2026-12-04T18:48:39Z]: Linked `architecture/agent-loop.md` to `architecture/tool-execution-pipeline.md` (runs every model-requested tool call through).
* **Update** [2026-12-04T18:48:26Z]: Updated concept `architecture/agent-loop.md`. — P3-06: offered tools now chosen by the tool selector
* **Creation** [2026-12-04T18:48:26Z]: Documented concept `decisions/tool-discovery.md` (Deterministic tool discovery (P3-06)). — P3-06 decision record (ADR-0025)

## 2026-12-03
* **Update** [2026-12-03T17:49:16Z]: Updated concept `decisions/context-builder.md`. — Redaction boundary detail aligned with the final code.
* **Relate** [2026-12-03T17:48:42Z]: Linked `decisions/context-builder.md` to `architecture/package-boundaries.md` (The context builder lives in agent-runtime as a pure module with no new package imports; the server reads rows and loads the prompt file.).
* **Relate** [2026-12-03T17:48:42Z]: Linked `decisions/context-builder.md` to `plan/prd-roadmap.md` (P3-05 is done (mock and fake only); P3-06 is next; live checks and two open questions are pending for the user.).
* **Relate** [2026-12-03T17:48:41Z]: Linked `decisions/context-builder.md` to `decisions/tool-execution-pipeline.md` (Shares the frame escaping code and re-sends stored tool frames byte for byte.).
* **Relate** [2026-12-03T17:48:41Z]: Linked `decisions/context-builder.md` to `requirements/untrusted-content-handling.md` (Adds the retrieved-item frame and request redaction to the untrusted-content rules.).
* **Relate** [2026-12-03T17:48:41Z]: Linked `decisions/context-builder.md` to `decisions/send-message-use-case.md` (prepareRun calls buildContext once per run; history-window and system-prompt were removed from the application layer.).
* **Relate** [2026-12-03T17:48:41Z]: Linked `decisions/context-builder.md` to `decisions/bounded-agent-loop.md` (Replaces the P3-04 history that left tool exchanges out; adds the redactor to the loop and seeds seen call ids from history.).
* **Update** [2026-12-03T17:48:41Z]: Updated concept `plan/prd-roadmap.md`. — P3-05 done (mock and fake only); P3-06 next.
* **Update** [2026-12-03T17:48:03Z]: Updated concept `decisions/send-message-use-case.md`. — P3-05: prepareRun uses buildContext; history-window and system-prompt removed.
* **Update** [2026-12-03T17:48:03Z]: Updated concept `requirements/untrusted-content-handling.md`. — P3-05: retrieved-item frame and request redaction added.
* **Update** [2026-12-03T17:47:28Z]: Updated concept `decisions/bounded-agent-loop.md`. — P3-05: tool exchanges are re-included in history, loop redacts every request, seen call ids seeded from history.
* **Creation** [2026-12-03T17:47:03Z]: Documented concept `decisions/context-builder.md` (Context builder, system prompt and request redaction (P3-05)). — P3-05 context builder decision recorded (ADR-0024).
* **Update** [2026-12-03T06:54:18Z]: Updated concept `decisions/bounded-agent-loop.md`. — ceiling value
* **Update** [2026-12-03T06:53:50Z]: Updated concept `plan/prd-roadmap.md`. — P3-04 done
* **Update** [2026-12-03T06:53:50Z]: Updated concept `architecture/tool-execution-pipeline.md`. — P3-04: stale not-composed statement
* **Update** [2026-12-03T06:53:50Z]: Updated concept `decisions/tool-execution-pipeline.md`. — P3-04: tool events landed
* **Update** [2026-12-03T06:53:50Z]: Updated concept `decisions/tool-execution-pipeline.md`. — P3-04: stale not-composed statement
* **Update** [2026-12-03T06:53:27Z]: Updated concept `architecture/tool-execution-pipeline.md`. — P3-04: caller stage
* **Update** [2026-12-03T06:53:27Z]: Updated concept `decisions/tool-execution-pipeline.md`. — P3-04: executor wired by the loop
* **Update** [2026-12-03T06:53:27Z]: Updated concept `decisions/durable-run-state-machine.md`. — P3-04: loop exercises tool states, new transition reasons
* **Update** [2026-12-03T06:53:27Z]: Updated concept `decisions/event-contract-and-sse.md`. — P3-04: tool events added to the event contract
* **Update** [2026-12-03T06:52:38Z]: Updated concept `decisions/send-message-use-case.md`. — P3-04: runInBackground now runs runAgent; tool_calls handled by the loop; publisher takes explicit message ids
* **Relate** [2026-12-03T06:52:11Z]: Linked `decisions/bounded-agent-loop.md` to `plan/prd-roadmap.md` (P3-04 is done (mock and fake only); P3-05 and P3-08 inherit the obligations listed here.).
* **Relate** [2026-12-03T06:52:11Z]: Linked `decisions/bounded-agent-loop.md` to `requirements/untrusted-content-handling.md` (Tool results stay framed untrusted data in the transcript; the limit notice is fixed words only; events carry no arguments or results.).
* **Relate** [2026-12-03T06:52:11Z]: Linked `decisions/bounded-agent-loop.md` to `decisions/send-message-use-case.md` (Replaces the single model call of sendMessage with runAgent; settle stays the only terminal writer.).
* **Relate** [2026-12-03T06:52:10Z]: Linked `decisions/bounded-agent-loop.md` to `decisions/event-contract-and-sse.md` (Adds tool.requested, tool.started and tool.completed (facts only) to the event contract.).
* **Relate** [2026-12-03T06:52:10Z]: Linked `decisions/bounded-agent-loop.md` to `decisions/durable-run-state-machine.md` (Exercises the tool states and adds the reasons tool_calls_requested, tools_started, tools_finished and limit_reached.).
* **Relate** [2026-12-03T06:52:10Z]: Linked `decisions/bounded-agent-loop.md` to `decisions/tool-execution-pipeline.md` (The loop calls the pipeline once per tool call, builds the scope and one ResultBudget per run, and maps ToolPipelineError to an internal failure.).
* **Relate** [2026-12-03T06:52:10Z]: Linked `decisions/bounded-agent-loop.md` to `architecture/agent-loop.md` (The architecture view of the loop this decision implements.).
* **Relate** [2026-12-03T06:52:10Z]: Linked `architecture/agent-loop.md` to `decisions/bounded-agent-loop.md` (The decision record of the implemented loop, limits and limit stop (P3-04, ADR-0023).).
* **Update** [2026-12-03T06:52:09Z]: Updated concept `architecture/agent-loop.md`. — P3-04: loop implemented (ADR-0023); limits, limit stop, cancel, restart facts updated
* **Creation** [2026-12-03T06:51:39Z]: Documented concept `decisions/bounded-agent-loop.md` (Bounded agent loop (P3-04)). — P3-04 bounded agent loop decision (ADR-0023)
* **Update** [2026-12-03T04:04:22Z]: Updated concept `architecture/tool-execution-pipeline.md`. — P3-03 review hardening: policy junk denies, final guard re-hash, ordinal validation, escaped-payload caps.
* **Update** [2026-12-03T04:04:02Z]: Updated concept `requirements/untrusted-content-handling.md`. — P3-03 review hardening: cap counts the escaped payload, issue lines sanitized.
* **Update** [2026-12-03T04:04:02Z]: Updated concept `decisions/tool-execution-pipeline.md`. — P3-03 review hardening: cap and budget count the escaped payload, junk policy decisions deny, callOrdinal validated, re-hash at the final guard, frozen copy for the gate, sanitized issue lines and error classes.
* **Update** [2026-12-03T03:09:36Z]: Updated concept `decisions/durable-run-state-machine.md`. — State the reconcile order and result shape added by P3-03.
* **Update** [2026-12-03T03:09:17Z]: Updated concept `architecture/package-boundaries.md`. — Correct wiring statement for agent-runtime and the tool_executions repository.
* **Update** [2026-12-03T03:09:17Z]: Updated concept `architecture/tool-execution-pipeline.md`. — Verify pipeline stage against final P3-03 code.
* **Update** [2026-12-03T03:08:49Z]: Updated concept `decisions/tool-execution-pipeline.md`. — Verify against final P3-03 code: frame, texts location, policy and duplicate semantics, key limit, schema details, wiring.
* **Update** [2026-12-03T03:08:27Z]: Updated concept `requirements/untrusted-content-handling.md`. — Align the tool result frame with the final P3-03 code: element name, label, data element, marker, budget notice.
* **Update** [2026-12-03T02:27:11Z]: Updated concept `plan/prd-roadmap.md`. — P3-03 done (ADR-0022), P3-04 next
* **Relate** [2026-12-03T02:26:58Z]: Linked `decisions/tool-execution-pipeline.md` to `architecture/package-boundaries.md` (Puts the pipeline in agent-runtime, not tool-registry, because of node:crypto.).
* **Relate** [2026-12-03T02:26:58Z]: Linked `decisions/tool-execution-pipeline.md` to `requirements/untrusted-content-handling.md` (Defines the tool result frame and its escaping rule.).
* **Relate** [2026-12-03T02:26:58Z]: Linked `decisions/tool-definition-and-registry.md` to `decisions/tool-execution-pipeline.md` (P3-03 discharges the ADR-0021 obligations: assignability check, single use, late enabled check, framing, per-run cap, and the idempotencyKey question.).
* **Update** [2026-12-03T02:26:48Z]: Updated concept `architecture/tool-execution-pipeline.md`. — Add P3-03 pipeline stage (ADR-0022)
* **Update** [2026-12-03T02:26:48Z]: Updated concept `decisions/durable-run-state-machine.md`. — Startup reconcile also interrupts running tool executions (P3-03, ADR-0022)
* **Update** [2026-12-03T02:26:16Z]: Updated concept `architecture/package-boundaries.md`. — Add agent-runtime package and its dependencies (P3-03)
* **Update** [2026-12-03T02:26:16Z]: Updated concept `requirements/untrusted-content-handling.md`. — Add P3-03 tool result frame format
* **Creation** [2026-12-03T02:25:58Z]: Documented concept `decisions/tool-execution-pipeline.md` (Tool execution pipeline (P3-03)). — P3-03 decision recorded (ADR-0022)
* **Update** [2026-12-03T02:07:17Z]: Updated concept `decisions/tool-definition-and-registry.md`. — Correct schema key limit wording to match final code
* **Update** [2026-12-03T01:52:04Z]: Updated concept `architecture/tool-execution-pipeline.md`. — Registry stage: parsed input hash, replay, late enabled check, default-deny listing, result caps
* **Update** [2026-12-03T01:52:04Z]: Updated concept `architecture/package-boundaries.md`. — Correct tool-registry lint claim (bare built-ins, globals)
* **Update** [2026-12-03T01:52:04Z]: Updated concept `decisions/tool-definition-and-registry.md`. — Review hardening: lint guard result, forbidden characters, limits, clone-then-validate, parsed input, listForModel default deny, new obligations
* **Update** [2026-12-03T01:18:58Z]: Updated concept `decisions/tool-definition-and-registry.md`. — Remove duplicate related links
* **Relate** [2026-12-03T01:18:38Z]: Linked `decisions/tool-definition-and-registry.md` to `decisions/gateway-adapter-tool-calling.md` (Tool IDs may not contain __ because the adapter encodes dots as __ and caps the wire name at 64).
* **Relate** [2026-12-03T01:18:38Z]: Linked `decisions/tool-definition-and-registry.md` to `architecture/package-boundaries.md` (tool-registry dependencies, domain vocabulary and the node:* ban).
* **Relate** [2026-12-03T01:18:38Z]: Linked `decisions/tool-definition-and-registry.md` to `architecture/tool-execution-pipeline.md` (The registry and catalog implement the resolve, validate and enabled steps).
* **Update** [2026-12-03T01:18:38Z]: Updated concept `decisions/tool-definition-and-registry.md`. — Align with final code: strictObject required, runtime guard in defineTool, ToolOutputError
* **Relate** [2026-12-03T01:14:19Z]: Linked `decisions/tool-definition-and-registry.md` to `plan/prd-roadmap.md` (P3-02 status and next PRD are tracked in the roadmap).
* **Update** [2026-12-03T01:14:19Z]: Updated concept `plan/prd-roadmap.md`. — P3-02 done (tool registry, ADR-0021), P3-03 next
* **Update** [2026-12-03T01:12:41Z]: Updated concept `architecture/package-boundaries.md`. — P3-02: tool-registry dependencies, domain vocabulary, node:* ban
* **Update** [2026-12-03T01:12:41Z]: Updated concept `architecture/tool-execution-pipeline.md`. — P3-02: registry and catalog stage, ValidatedInput brand
* **Creation** [2026-12-03T01:12:26Z]: Documented concept `decisions/tool-definition-and-registry.md` (Tool definition and registry (P3-02)).
* **Update** [2026-12-03T00:55:40Z]: Updated concept `decisions/durable-run-state-machine.md`. — P3-01 fix: interrupted sources, usage rule, settle window, single-process known risk, retention note, modelId source.
* **Update** [2026-12-03T00:55:40Z]: Updated concept `decisions/send-message-use-case.md`. — P3-01 fix: code list names reconcile-interrupted-runs and run-tracker (recover-interrupted-messages was deleted).

## 2026-12-02
* **Relate** [2026-12-02T23:57:35Z]: Linked `decisions/durable-run-state-machine.md` to `architecture/tool-execution-pipeline.md` (Defines the tool states (tool_policy_check, awaiting_approval, tool_running, continuing_model) that the pipeline and the loop exercise from P3-04.).
* **Relate** [2026-12-02T23:57:35Z]: Linked `decisions/durable-run-state-machine.md` to `decisions/event-contract-and-sse.md` (RunErrorCode stays unchanged: interrupted is a status of the run record, and no run.interrupted event exists.).
* **Relate** [2026-12-02T23:57:35Z]: Linked `decisions/durable-run-state-machine.md` to `decisions/conversation-http-api.md` (Adds GET /api/v1/runs/:id (RunDto) and the run error mappings to the HTTP API.).
* **Relate** [2026-12-02T23:57:34Z]: Linked `decisions/durable-run-state-machine.md` to `decisions/chat-repositories.md` (Adds RunRepository to ChatRepositories and keeps failInterruptedStreaming as an orphan sweep; withTransaction cannot nest, which shapes the settle order.).
* **Relate** [2026-12-02T23:57:34Z]: Linked `decisions/durable-run-state-machine.md` to `decisions/send-message-use-case.md` (Makes the runs of this use case durable: run created first, settle order message CAS then run transition, ActiveRuns kept as the in-process handle.).
* **Relate** [2026-12-02T23:57:34Z]: Linked `plan/prd-roadmap.md` to `decisions/durable-run-state-machine.md` (P3-01 is done except the manual kill-the-server check, and is recorded here; P3-02 is next.).
* **Update** [2026-12-02T23:57:34Z]: Updated concept `plan/prd-roadmap.md`. — P3-01 done except the manual kill-the-server check (ADR-0020); P3-02 is next.
* **Update** [2026-12-02T23:57:08Z]: Updated concept `decisions/conversation-http-api.md`. — P3-01: GET /api/v1/runs/:id added (RunDto, run_not_found, 409 conversation_busy for run_already_active).
* **Update** [2026-12-02T23:57:08Z]: Updated concept `decisions/chat-repositories.md`. — P3-01: runs joins ChatRepositories, failInterruptedStreaming kept as an orphan sweep (ADR-0020).
* **Update** [2026-12-02T23:56:37Z]: Updated concept `decisions/send-message-use-case.md`. — P3-01: runs are durable, ActiveRuns is only the in-process handle, failInterruptedStreaming is kept as an orphan sweep (ADR-0020).
* **Creation** [2026-12-02T23:56:17Z]: Documented concept `decisions/durable-run-state-machine.md` (Durable run state machine and startup reconciliation (P3-01)). — P3-01 decision recorded from ADR-0020.
* **Update** [2026-12-02T23:24:03Z]: Updated concept `plan/prd-roadmap.md`. — P2-08 done except browser check; Phase 2 gate automated green, manual pending; Phase 3 next
* **Update** [2026-12-02T23:24:03Z]: Updated concept `decisions/conversation-http-api.md`. — P2-08: auto-title amendment
* **Relate** [2026-12-02T23:23:30Z]: Linked `decisions/conversation-navigation-and-history-ui.md` to `plan/prd-roadmap.md` (P2-08 is done except the browser check; the Phase 2 gate manual walkthrough is pending.).
* **Relate** [2026-12-02T23:23:30Z]: Linked `decisions/conversation-navigation-and-history-ui.md` to `decisions/conversation-http-api.md` (Amends it with the server auto-title and consumes PATCH archive, the list and activeRunId.).
* **Relate** [2026-12-02T23:23:30Z]: Linked `decisions/conversation-navigation-and-history-ui.md` to `decisions/web-client-and-api-client.md` (Builds the list, rename and archive on the typed API client and keeps the no-secrets, fixed-error-text rules.).
* **Relate** [2026-12-02T23:23:30Z]: Linked `decisions/conversation-navigation-and-history-ui.md` to `decisions/chat-ui-and-markdown-rendering.md` (Replaces the ChatController seam with routing and keeps the useRun options and adoption.).
* **Update** [2026-12-02T23:23:30Z]: Updated concept `decisions/chat-ui-and-markdown-rendering.md`. — P2-08: ChatController seam replaced by routing; tail parameter still deferred
* **Creation** [2026-12-02T23:23:10Z]: Documented concept `decisions/conversation-navigation-and-history-ui.md` (Conversation navigation and history UI (P2-08)). — P2-08 decision: navigation, list, toasts, seam and auto-title
* **Update** [2026-12-02T21:14:08Z]: Updated concept `decisions/web-client-and-api-client.md`. — Point P2-07 obligations to the P2-07 decision
* **Update** [2026-12-02T21:14:08Z]: Updated concept `plan/prd-roadmap.md`. — P2-07 done except browser check; P2-08 next
* **Relate** [2026-12-02T21:13:35Z]: Linked `decisions/chat-ui-and-markdown-rendering.md` to `decisions/event-contract-and-sse.md` (Consumes the event stream: seq dedupe, replay from seq 0 on reattach, authoritative final assistant.message.).
* **Relate** [2026-12-02T21:13:35Z]: Linked `decisions/chat-ui-and-markdown-rendering.md` to `decisions/send-message-use-case.md` (Relies on one active run per conversation (409 conversation_busy attach), terminal events and retry as a new user message.).
* **Relate** [2026-12-02T21:13:35Z]: Linked `decisions/chat-ui-and-markdown-rendering.md` to `requirements/untrusted-content-handling.md` (Model output is untrusted in the UI: a typed-AST Markdown renderer with no raw HTML, no images and restricted link schemes.).
* **Relate** [2026-12-02T21:13:35Z]: Linked `decisions/chat-ui-and-markdown-rendering.md` to `decisions/web-client-and-api-client.md` (Builds the chat UI on the P2-06 client and shell and fulfils its P2-07 obligations (replay_gap and activeRunId recovery, sanitizing renderer); user-event and jest-dom were not added.).
* **Creation** [2026-12-02T21:13:28Z]: Documented concept `decisions/chat-ui-and-markdown-rendering.md` (Chat UI, run state and Markdown rendering (P2-07)). — Record P2-07 chat UI and Markdown renderer decision (ADR-0018)
* **Update** [2026-12-02T18:55:36Z]: Updated concept `decisions/monorepo-tooling.md`. — P2-06: Vitest projects, web scripts, React hooks lint.
* **Update** [2026-12-02T18:55:36Z]: Updated concept `architecture/package-boundaries.md`. — Record apps/web and packages/api-client as the first client packages (P2-06).
* **Update** [2026-12-02T18:55:36Z]: Updated concept `plan/prd-roadmap.md`. — P2-06 done except the manual browser check; P2-07 next.
* **Relate** [2026-12-02T18:55:12Z]: Linked `decisions/web-client-and-api-client.md` to `requirements/untrusted-content-handling.md` (Server responses and model output are untrusted in the client: strict parsing, no raw HTML, CSP required before serving.).
* **Relate** [2026-12-02T18:55:12Z]: Linked `decisions/web-client-and-api-client.md` to `decisions/monorepo-tooling.md` (Adds Vitest projects, web scripts and React lint rules to the tooling.).
* **Relate** [2026-12-02T18:55:12Z]: Linked `decisions/web-client-and-api-client.md` to `architecture/package-boundaries.md` (Adds apps/web and packages/api-client under the client rule: api-client and shared only, no credentials, no orchestration.).
* **Relate** [2026-12-02T18:55:12Z]: Linked `decisions/web-client-and-api-client.md` to `decisions/event-contract-and-sse.md` (Reads the SSE stream with Last-Event-ID replay, heartbeats and the 404 or 410 or 503 pre-stream errors defined there.).
* **Relate** [2026-12-02T18:55:11Z]: Linked `decisions/web-client-and-api-client.md` to `decisions/conversation-http-api.md` (Consumes the P2-05 routes and fulfils its client obligations (relative URLs, proxy changeOrigin, JSON content type, shared schemas).).
* **Creation** [2026-12-02T18:55:03Z]: Documented concept `decisions/web-client-and-api-client.md` (Web client scaffold and typed API client (P2-06)). — Record P2-06 decision (ADR-0017).
* **Update** [2026-12-02T17:45:54Z]: Updated concept `decisions/config-and-logging.md`. — ANTON_ALLOWED_ORIGINS, loopback-only ANTON_HOST and the request log serializer (P2-05).
* **Update** [2026-12-02T17:45:54Z]: Updated concept `decisions/event-contract-and-sse.md`. — P2-05 obligations fulfilled (ADR-0016), authorization left for P5-06.
* **Update** [2026-12-02T17:45:54Z]: Updated concept `decisions/send-message-use-case.md`. — P2-05 obligations fulfilled (ADR-0016), authorization left for P5-06.
* **Update** [2026-12-02T17:45:17Z]: Updated concept `plan/prd-roadmap.md`. — P2-05 done, next P2-06.
* **Relate** [2026-12-02T17:45:02Z]: Linked `decisions/conversation-http-api.md` to `requirements/untrusted-content-handling.md` (Request input is untrusted: strict validation, fixed error messages, no values echoed, and no bodies or message text in logs.).
* **Relate** [2026-12-02T17:45:02Z]: Linked `decisions/conversation-http-api.md` to `architecture/package-boundaries.md` (DTO schemas live in packages/shared, routes and wiring in apps/server, and the dev entry is excluded from the build.).
* **Relate** [2026-12-02T17:45:02Z]: Linked `decisions/conversation-http-api.md` to `plan/prd-roadmap.md` (P2-05 is done and recorded here; P2-06 is next and inherits the client obligations.).
* **Relate** [2026-12-02T17:45:02Z]: Linked `decisions/conversation-http-api.md` to `decisions/config-and-logging.md` (Adds ANTON_ALLOWED_ORIGINS, the loopback-only ANTON_HOST rule and a method-and-path request log serializer.).
* **Relate** [2026-12-02T17:45:01Z]: Linked `decisions/conversation-http-api.md` to `decisions/server-skeleton.md` (Extends the Fastify app, request ids and error shape with routes, framework error handling and the access guard.).
* **Relate** [2026-12-02T17:45:01Z]: Linked `decisions/conversation-http-api.md` to `decisions/chat-repositories.md` (Maps RepositoryError codes to fixed responses and uses the atomic ConversationRepository.update for PATCH.).
* **Relate** [2026-12-02T17:45:01Z]: Linked `decisions/conversation-http-api.md` to `decisions/event-contract-and-sse.md` (Serves the SSE stream route, registers the SSE shutdown hook and wires the registry; authorization stays open for P5-06.).
* **Relate** [2026-12-02T17:45:01Z]: Linked `decisions/conversation-http-api.md` to `decisions/send-message-use-case.md` (Exposes sendMessage and cancelRun over HTTP and fulfils the P2-05 obligations of the use case.).
* **Creation** [2026-12-02T17:44:51Z]: Documented concept `decisions/conversation-http-api.md` (Conversation HTTP API, access policy and dev fake model (P2-05)). — P2-05 documented: ADR-0016, route table, access policy, dev:fake entry and obligations.
* **Update** [2026-12-02T16:38:23Z]: Updated concept `decisions/event-contract-and-sse.md`. — P2-04 obligations fulfilled; P2-05 and P5-06 remain
* **Update** [2026-12-02T16:38:23Z]: Updated concept `decisions/chat-repositories.md`. — Orphaned streaming recovery and wiring done in P2-04
* **Update** [2026-12-02T16:38:23Z]: Updated concept `plan/prd-roadmap.md`. — P2-04 done, next P2-05
* **Relate** [2026-12-02T16:37:50Z]: Linked `decisions/send-message-use-case.md` to `requirements/untrusted-content-handling.md` (User text is validated strictly, provider errors become fixed messages, and prompts, answers and error text are never logged.).
* **Relate** [2026-12-02T16:37:50Z]: Linked `decisions/send-message-use-case.md` to `architecture/tool-execution-pipeline.md` (No tools are offered in P2-04: tool_calls finishes fail and tool-call events are ignored until the loop and pipeline arrive in Phase 3.).
* **Relate** [2026-12-02T16:37:50Z]: Linked `decisions/send-message-use-case.md` to `architecture/package-boundaries.md` (The use case lives in apps/server/src/application until agent-runtime exists (P3-04); it imports only provider contract types.).
* **Relate** [2026-12-02T16:37:49Z]: Linked `decisions/send-message-use-case.md` to `plan/prd-roadmap.md` (P2-04 is done and recorded here; P2-05, P3-01, P3-04 and P3-05 inherit the obligations.).
* **Relate** [2026-12-02T16:37:49Z]: Linked `decisions/send-message-use-case.md` to `decisions/sqlite-foundation.md` (Wired in main.ts after the database starts; shutdown closes the database last.).
* **Relate** [2026-12-02T16:37:49Z]: Linked `decisions/send-message-use-case.md` to `decisions/chat-repositories.md` (Uses the repositories (compare-and-swap status transitions) and adds failInterruptedStreaming; rejects appends to archived conversations.).
* **Relate** [2026-12-02T16:37:49Z]: Linked `decisions/send-message-use-case.md` to `decisions/event-contract-and-sse.md` (Fulfils the P2-04 obligations of the event contract: run.started before the runId, one terminal event, safe errors, run prefix.).
* **Creation** [2026-12-02T16:37:39Z]: Documented concept `decisions/send-message-use-case.md` (Send-message use case and run lifecycle (P2-04)). — P2-04 decision record (ADR-0015)
* **Relate** [2026-12-02T05:47:45Z]: Linked `plan/prd-roadmap.md` to `decisions/event-contract-and-sse.md` (P2-03 is done and recorded here; P2-04 inherits its obligations.).
* **Update** [2026-12-02T05:47:44Z]: Updated concept `plan/prd-roadmap.md`. — P2-03 done, next P2-04
* **Relate** [2026-12-02T05:47:31Z]: Linked `decisions/event-contract-and-sse.md` to `requirements/untrusted-content-handling.md` (Event text is untrusted: fixed run error messages, no payload logging, and model text stays inside the JSON data line.).
* **Relate** [2026-12-02T05:47:31Z]: Linked `decisions/event-contract-and-sse.md` to `architecture/package-boundaries.md` (Event types and the EventBus port sit in domain so agent-runtime can import them; schemas in shared; bus and SSE in apps/server.).
* **Relate** [2026-12-02T05:47:31Z]: Linked `decisions/event-contract-and-sse.md` to `plan/prd-roadmap.md` (P2-03 is done and recorded here; P2-04 and P2-05 inherit the obligations listed here.).
* **Relate** [2026-12-02T05:47:31Z]: Linked `decisions/event-contract-and-sse.md` to `decisions/server-skeleton.md` (Adds sendErrorResponse to the error handling, and the SSE shutdown hook and request-id header follow the server skeleton conventions.).
* **Relate** [2026-12-02T05:47:31Z]: Linked `decisions/event-contract-and-sse.md` to `decisions/sqlite-foundation.md` (A client that falls behind the in-memory buffer gets 410 and reloads the run from SQLite, the durable source of truth.).
* **Relate** [2026-12-02T05:47:30Z]: Linked `decisions/event-contract-and-sse.md` to `decisions/chat-repositories.md` (Builds on the repositories: run events reference stored message IDs, and orphaned streaming rows need the same startup reconciliation.).
* **Creation** [2026-12-02T05:47:22Z]: Documented concept `decisions/event-contract-and-sse.md` (Event contract and SSE transport (P2-03)). — P2-03 done: event contract, bus and SSE transport recorded (ADR-0014)
* **Update** [2026-12-02T04:43:34Z]: Updated concept `decisions/sqlite-foundation.md`. — Mark P2-02 repository obligation done.
* **Update** [2026-12-02T04:43:34Z]: Updated concept `plan/prd-roadmap.md`. — P2-02 done, next P2-03.
* **Relate** [2026-12-02T04:43:33Z]: Linked `decisions/chat-repositories.md` to `requirements/testing-strategy.md` (One contract suite runs against the SQLite and in-memory implementations.).
* **Relate** [2026-12-02T04:43:33Z]: Linked `decisions/chat-repositories.md` to `requirements/untrusted-content-handling.md` (Stored titles and message text are untrusted data and need framing before reaching the model or logs.).
* **Relate** [2026-12-02T04:43:33Z]: Linked `decisions/chat-repositories.md` to `architecture/package-boundaries.md` (domain defines interfaces and ports, packages/database implements them and now depends on domain and zod.).
* **Relate** [2026-12-02T04:43:33Z]: Linked `decisions/chat-repositories.md` to `plan/prd-roadmap.md` (P2-02 is done; later PRDs inherit the obligations listed here.).
* **Relate** [2026-12-02T04:43:32Z]: Linked `decisions/chat-repositories.md` to `decisions/sqlite-foundation.md` (Builds on the schema, sequence column and withTransaction from ADR-0012.).
* **Creation** [2026-12-02T04:43:13Z]: Documented concept `decisions/chat-repositories.md` (Chat repositories contract (P2-02)). — Record P2-02 chat repositories decision (ADR-0013).
* **Update** [2026-12-02T03:50:12Z]: Updated concept `decisions/monorepo-tooling.md`. — Node floor raised to 24.15 and SQLite binding reason updated (P2-01)
* **Update** [2026-12-02T03:50:12Z]: Updated concept `decisions/config-and-logging.md`. — Add ANTON_DATABASE_PATH (P2-01)
* **Update** [2026-12-02T03:50:12Z]: Updated concept `decisions/sqlite-and-obsidian-storage.md`. — Point to the implemented SQLite foundation
* **Update** [2026-12-02T03:50:11Z]: Updated concept `plan/prd-roadmap.md`. — P2-01 done
* **Relate** [2026-12-02T03:49:46Z]: Linked `decisions/sqlite-foundation.md` to `architecture/package-boundaries.md` (packages/database imports no workspace package; apps/server wires it.).
* **Relate** [2026-12-02T03:49:45Z]: Linked `decisions/sqlite-foundation.md` to `decisions/config-and-logging.md` (Adds ANTON_DATABASE_PATH to the config and logs only file base names.).
* **Relate** [2026-12-02T03:49:45Z]: Linked `decisions/sqlite-foundation.md` to `plan/prd-roadmap.md` (P2-01 is done; later PRDs inherit the obligations listed here.).
* **Relate** [2026-12-02T03:49:45Z]: Linked `decisions/sqlite-foundation.md` to `decisions/sqlite-and-obsidian-storage.md` (Implements the SQLite side of the storage split: WAL, migrations, backup before migrating.).
* **Creation** [2026-12-02T03:49:38Z]: Documented concept `decisions/sqlite-foundation.md` (SQLite foundation on node:sqlite (P2-01)). — P2-01 done; recorded in ADR-0012
* **Relate** [2026-12-02T03:03:32Z]: Linked `decisions/provider-smoke-cli-and-live-tests.md` to `plan/prd-roadmap.md` (P1-07 tooling is done, the Phase 1 gate waits for the user's live run).
* **Relate** [2026-12-02T03:03:31Z]: Linked `decisions/provider-smoke-cli-and-live-tests.md` to `requirements/testing-strategy.md` (Implements the opt-in real gateway test rule).
* **Relate** [2026-12-02T03:03:31Z]: Linked `decisions/provider-smoke-cli-and-live-tests.md` to `facts/ibm-gateway.md` (Targets the unverified gateway facts, not run yet).
* **Relate** [2026-12-02T03:03:31Z]: Linked `decisions/provider-smoke-cli-and-live-tests.md` to `decisions/provider-agnostic-models.md` (Adds a live half to the shared conformance suite).
* **Relate** [2026-12-02T03:03:31Z]: Linked `decisions/provider-smoke-cli-and-live-tests.md` to `decisions/gateway-adapter-streaming.md` (Provides the tooling for the live streaming and abort checks that P1-05 left open).
* **Relate** [2026-12-02T03:03:30Z]: Linked `decisions/provider-smoke-cli-and-live-tests.md` to `decisions/gateway-adapter-tool-calling.md` (Provides the tooling for the live checks that P1-06 left open).
* **Update** [2026-12-02T03:03:20Z]: Updated concept `requirements/testing-strategy.md`. — P1-07: opt-in live test rules
* **Update** [2026-12-02T03:03:20Z]: Updated concept `decisions/provider-agnostic-models.md`. — P1-07: live suite semantics (liveVerify, exclusions, dry run)
* **Update** [2026-12-02T03:03:20Z]: Updated concept `facts/ibm-gateway.md`. — P1-07: live-check item list, where results will be recorded, still no real gateway call
* **Update** [2026-12-02T03:03:20Z]: Updated concept `plan/prd-roadmap.md`. — P1-07 tooling done, Phase 1 gate pending the user's live run, next Phase 2 on the fake provider
* **Creation** [2026-12-02T03:02:35Z]: Documented concept `decisions/provider-smoke-cli-and-live-tests.md` (Provider smoke CLI and opt-in live tests (P1-07)). — Record ADR-0011: P1-07 smoke CLI and opt-in live tests
* **Relate** [2026-12-02T01:21:40Z]: Linked `decisions/gateway-adapter-tool-calling.md` to `plan/prd-roadmap.md` (P1-06 is done, live checks move to P1-07).
* **Relate** [2026-12-02T01:21:40Z]: Linked `decisions/gateway-adapter-tool-calling.md` to `requirements/approval-integrity.md` (Rejects unrepresentable numbers so the executed arguments equal the hashed ones).
* **Relate** [2026-12-02T01:21:40Z]: Linked `decisions/gateway-adapter-tool-calling.md` to `architecture/tool-execution-pipeline.md` (Leaves the listed obligations to the runtime, policy and approval layers).
* **Relate** [2026-12-02T01:21:40Z]: Linked `decisions/gateway-adapter-tool-calling.md` to `facts/ibm-gateway.md` (Maps the observed tool and structured output formats, mock-verified only, streamed calls synthetic).
* **Relate** [2026-12-02T01:21:39Z]: Linked `decisions/gateway-adapter-tool-calling.md` to `decisions/provider-agnostic-models.md` (Extends the conformance suite to 14 cases and turns on tool and structured output capabilities).
* **Relate** [2026-12-02T01:21:39Z]: Linked `decisions/gateway-adapter-tool-calling.md` to `decisions/gateway-adapter-streaming.md` (Builds on the P1-05 stream reader: adds streamed tool-call accumulation and release at [DONE]).
* **Update** [2026-12-02T01:21:29Z]: Updated concept `plan/prd-roadmap.md`. — Status through P1-06, next P1-07
* **Update** [2026-12-02T01:21:29Z]: Updated concept `facts/ibm-gateway.md`. — P1-06: tools and structured output now mapped, mock-verified only; streamed tool calls are synthetic
* **Update** [2026-12-02T01:21:29Z]: Updated concept `decisions/provider-agnostic-models.md`. — P1-06: conformance case 14, capabilities, skipped list now only image input
* **Update** [2026-12-02T01:21:29Z]: Updated concept `decisions/gateway-adapter-streaming.md`. — Note that P1-06 turned on tool calling and structured output, and that stream usage is unchanged
* **Update** [2026-12-02T01:21:29Z]: Updated concept `architecture/tool-execution-pipeline.md`. — Add the obligations the P1-06 gateway adapter leaves to the runtime and policy layers
* **Creation** [2026-12-02T01:20:42Z]: Documented concept `decisions/gateway-adapter-tool-calling.md` (IBM gateway adapter: tool calling and structured output (P1-06)). — Record ADR-0010 for P1-06 tool calling and structured output
* **Relate** [2026-12-02T00:33:17Z]: Linked `plan/prd-roadmap.md` to `decisions/gateway-adapter-streaming.md` (P1-05 is done and recorded here, next is P1-06).
* **Relate** [2026-12-02T00:33:17Z]: Linked `decisions/gateway-adapter-streaming.md` to `facts/ibm-gateway.md` (Maps the observed stream format (SSE, no usage chunk) and marks what is mock-verified only).
* **Relate** [2026-12-02T00:33:17Z]: Linked `decisions/gateway-adapter-streaming.md` to `decisions/provider-agnostic-models.md` (Extends the conformance suite (streamUsage opt-in, timeout stream half, skipped-half reporting)).
* **Relate** [2026-12-02T00:33:16Z]: Linked `decisions/gateway-adapter-streaming.md` to `decisions/gateway-adapter-text-and-errors.md` (Builds on the P1-04 adapter: replaces the stream() placeholder and resolves the stream deadline it left open).
* **Update** [2026-12-02T00:33:10Z]: Updated concept `plan/prd-roadmap.md`. — P1-05 done, next P1-06.
* **Update** [2026-12-02T00:33:10Z]: Updated concept `facts/ibm-gateway.md`. — P1-05: record what is mock-verified versus live-verified, stream usage not requested.
* **Update** [2026-12-02T00:33:09Z]: Updated concept `decisions/provider-agnostic-models.md`. — P1-05 conformance changes: streamUsage opt-in, timeout stream half, skipped-half reporting.
* **Update** [2026-12-02T00:33:09Z]: Updated concept `decisions/gateway-adapter-text-and-errors.md`. — P1-05 replaced the stream() placeholder, decided the stream deadline and closed the skipped-half report.
* **Creation** [2026-12-02T00:32:39Z]: Documented concept `decisions/gateway-adapter-streaming.md` (IBM gateway adapter: streaming and cancellation (P1-05)). — Record ADR-0009 (P1-05 streaming and cancellation).

## 2026-12-01
* **Update** [2026-12-01T23:28:39Z]: Updated concept `plan/prd-roadmap.md`. — Refresh status after P1-04
* **Update** [2026-12-01T23:28:31Z]: Updated concept `decisions/gateway-adapter-family.md`. — Point to the P1-04 implementation decision
* **Update** [2026-12-01T23:28:31Z]: Updated concept `facts/ibm-gateway.md`. — Note P1-04 adapter status and unobserved errors
* **Update** [2026-12-01T23:28:31Z]: Updated concept `decisions/provider-agnostic-models.md`. — Conformance suite changes and first real adapter (P1-04, ADR-0008)
* **Relate** [2026-12-01T23:28:10Z]: Linked `decisions/gateway-adapter-text-and-errors.md` to `facts/ibm-gateway.md` (Maps the observed gateway facts and marks which error statuses are still unobserved).
* **Relate** [2026-12-01T23:28:10Z]: Linked `decisions/gateway-adapter-text-and-errors.md` to `decisions/provider-agnostic-models.md` (First real adapter run through the ADR-0006 conformance suite, which it extended).
* **Relate** [2026-12-01T23:28:09Z]: Linked `decisions/gateway-adapter-text-and-errors.md` to `decisions/gateway-adapter-family.md` (Implements the adapter family chosen in ADR-0007 for text and errors).
* **Creation** [2026-12-01T23:28:02Z]: Documented concept `decisions/gateway-adapter-text-and-errors.md` (IBM gateway adapter: text and errors (P1-04)). — Record ADR-0008 (P1-04 adapter decisions)
* **Relate** [2026-12-01T19:30:21Z]: Linked `decisions/provider-agnostic-models.md` to `decisions/gateway-adapter-family.md` (First adapter: OpenAI Chat Completions against the IBM gateway).
* **Relate** [2026-12-01T19:30:21Z]: Linked `decisions/gateway-adapter-family.md` to `decisions/provider-agnostic-models.md` (The adapter implements the provider contract and passes the conformance suite).
* **Relate** [2026-12-01T19:30:21Z]: Linked `decisions/gateway-adapter-family.md` to `facts/ibm-gateway.md` (The verified gateway facts this decision rests on).
* **Creation** [2026-12-01T19:30:14Z]: Documented concept `decisions/gateway-adapter-family.md` (Gateway adapter family: OpenAI Chat Completions). — P1-03: adapter family decided (ADR-0007)
* **Update** [2026-12-01T19:30:14Z]: Updated concept `facts/ibm-gateway.md`. — P1-03: probe run, contract verified (ADR-0007)

## 2026-11-30
* **Update** [2026-11-30T22:29:50Z]: Updated concept `facts/ibm-gateway.md`. — P1-03: probe script and guide prepared, not yet run
* **Update** [2026-11-30T22:10:39Z]: Updated concept `decisions/provider-agnostic-models.md`. — P1-02: fake provider and conformance suite implemented (ADR-0006)
* **Update** [2026-11-30T18:58:08Z]: Updated concept `decisions/provider-agnostic-models.md`. — P1-01: contract implemented; recorded error delivery, capability guard, lint rule and workspace resolution (ADR-0005).
* **Update** [2026-11-30T18:58:08Z]: Updated concept `decisions/docs-split.md`. — P1-01: ADR-0004 retired the exact-rebuild check so docs/05 can be edited.

## 2026-11-27
* **Creation** [2026-11-27T09:02:40Z]: Documented concept `decisions/docs-split.md` (Specification split into docs/). — Record P0-04 docs split decision
* **Creation** [2026-11-27T08:44:49Z]: Documented concept `decisions/server-skeleton.md` (Server skeleton, request IDs and error shape). — Record P0-03 server skeleton decision
* **Creation** [2026-11-27T08:36:33Z]: Documented concept `decisions/config-and-logging.md` (Config loading and log redaction). — Record P0-02 config and logging decision

## 2026-11-26
* **Creation** [2026-11-26T23:30:38Z]: Documented concept `decisions/monorepo-tooling.md` (Monorepo tooling choices). — Record P0-01 tooling decision
* **Relate** [2026-11-26T23:05:45Z]: Linked `plan/prd-roadmap.md` to `facts/ibm-gateway.md` (P1-03 gateway probe is an open dependency).
* **Relate** [2026-11-26T23:05:45Z]: Linked `plan/prd-roadmap.md` to `requirements/first-release-scope.md` (ordered plan that delivers the first release).
* **Relate** [2026-11-26T23:05:45Z]: Linked `requirements/testing-strategy.md` to `requirements/security-invariants.md` (security tests prove the invariants).
* **Relate** [2026-11-26T23:05:45Z]: Linked `requirements/first-release-scope.md` to `architecture/modular-monolith.md` (scope of what the monolith delivers first).
* **Relate** [2026-11-26T23:05:45Z]: Linked `decisions/deployment-targets.md` to `requirements/security-invariants.md` (remote access must satisfy the invariants).
* **Relate** [2026-11-26T23:05:45Z]: Linked `decisions/voice-mode-scope.md` to `architecture/agent-loop.md` (voice reuses the normal conversation and agent path).
* **Relate** [2026-11-26T23:05:45Z]: Linked `decisions/brave-web-search.md` to `requirements/untrusted-content-handling.md` (search results are external untrusted content).
* **Relate** [2026-11-26T23:05:45Z]: Linked `decisions/obsidian-vault-policy.md` to `requirements/security-invariants.md` (path and write restrictions enforce the invariants).
* **Relate** [2026-11-26T23:05:45Z]: Linked `decisions/sqlite-and-obsidian-storage.md` to `decisions/obsidian-vault-policy.md` (vault access rules built on the storage split).
* **Relate** [2026-11-26T23:05:45Z]: Linked `decisions/provider-agnostic-models.md` to `facts/ibm-gateway.md` (first adapter targets this gateway).
* **Relate** [2026-11-26T23:05:45Z]: Linked `requirements/security-invariants.md` to `requirements/untrusted-content-handling.md` (untrusted content rules are a core invariant).
* **Relate** [2026-11-26T23:05:45Z]: Linked `requirements/security-invariants.md` to `requirements/approval-integrity.md` (approval rules are a core invariant).
* **Relate** [2026-11-26T23:05:45Z]: Linked `architecture/tool-execution-pipeline.md` to `requirements/untrusted-content-handling.md` (labels tool results as untrusted data).
* **Relate** [2026-11-26T23:05:45Z]: Linked `architecture/tool-execution-pipeline.md` to `requirements/approval-integrity.md` (pauses for approvals bound to exact arguments).
* **Relate** [2026-11-26T23:05:45Z]: Linked `architecture/agent-loop.md` to `decisions/provider-agnostic-models.md` (calls models only through the ModelProvider contract).
* **Relate** [2026-11-26T23:05:45Z]: Linked `architecture/agent-loop.md` to `architecture/tool-execution-pipeline.md` (runs every model-requested tool call through).
* **Relate** [2026-11-26T23:05:45Z]: Linked `architecture/package-boundaries.md` to `architecture/agent-loop.md` (agent-runtime depends only on interfaces).
* **Relate** [2026-11-26T23:05:45Z]: Linked `architecture/modular-monolith.md` to `architecture/package-boundaries.md` (dependency rules that keep the monolith modular).
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `plan/prd-roadmap.md` (PRD roadmap and open items). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `requirements/testing-strategy.md` (Testing strategy). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `requirements/first-release-scope.md` (First release scope and non-goals). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `requirements/untrusted-content-handling.md` (Untrusted content handling). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `requirements/approval-integrity.md` (Approval integrity). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `requirements/security-invariants.md` (Security invariants). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `decisions/deployment-targets.md` (Deployment targets and remote access). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `decisions/voice-mode-scope.md` (Voice mode scope). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `decisions/brave-web-search.md` (Brave Search API for web search). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `decisions/obsidian-vault-policy.md` (Obsidian vault access policy). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `decisions/sqlite-and-obsidian-storage.md` (SQLite for operations, Obsidian for knowledge). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `facts/ibm-gateway.md` (IBM gateway (first model route)). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `decisions/provider-agnostic-models.md` (Provider-agnostic model layer). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `architecture/tool-execution-pipeline.md` (Tool execution pipeline). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `architecture/agent-loop.md` (Bounded agent loop). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `architecture/package-boundaries.md` (Package boundaries and dependency rules). — Initial population from SPECIFICATION.md and planning session
* **Creation** [2026-11-26T23:05:22Z]: Documented concept `architecture/modular-monolith.md` (Modular monolith). — Initial population from SPECIFICATION.md and planning session
* **Creation**: Initialized OKF v0.3 project memory.
