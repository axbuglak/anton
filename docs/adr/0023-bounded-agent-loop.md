# ADR-0023: Bounded agent loop

- Status: Accepted
- Date: 2026-12-03

## Context

Until P3-04 a run made exactly one model call ([ADR-0015](0015-send-message-use-case-and-run-lifecycle.md)). The run state machine already had the tool states ([ADR-0020](0020-durable-run-state-machine-and-startup-reconciliation.md)), the registry and catalog existed ([ADR-0021](0021-tool-definition-and-registry.md)) and every tool call had one guarded path ([ADR-0022](0022-tool-execution-pipeline.md)). Nothing drove them. Spec 6.2 and 6.3 ask for a model/tool loop under hard limits, and 6.10 asks for cancellation that stops new tool calls.

Facts and constraints:

- The model proposes and the application decides. Tool calls, their arguments and results are untrusted (CLAUDE.md security rules).
- Audit rows and events carry IDs, hashes and statuses only. Prompts, note bodies, tool arguments and tool results are never logged or put in events.
- `agent-runtime` sees only interfaces. The server owns storage, the event bus and the provider, so the loop needs ports.
- The run has one terminal writer, `settle` in `apps/server`, which keeps the terminal event, the message status and the run row consistent ([ADR-0015](0015-send-message-use-case-and-run-lifecycle.md)).
- The gateway adapter already retries transient failures before the response headers (`IBM_GATEWAY_MAX_RETRIES`, [ADR-0009](0009-ibm-gateway-streaming-and-cancellation.md)).
- Repositories are synchronous and `withTransaction` does not nest ([ADR-0013](0013-chat-repositories.md)).
- The real gateway and a real model were never called. How the gateway treats an assistant message with tool calls and no text, several tool results in a row, or `finish_reason: tool_calls` is unobserved (see Known unverified).

## Decision

### Structure

The loop is a plain function, `runAgent(input, deps)`, in `packages/agent-runtime/src/loop/`, with an explicit `LoopState` (round, executions used, ordinal, seen call IDs, usage, retries used, one `ResultBudget`, the message list, the open message ID). No class, no framework, no hidden global state. It returns a `LoopOutcome` (`completed`, `failed` or `cancelled`) and never throws for a model or tool problem. It throws only `RangeError` for invalid limits, before anything runs. A port fault (a repository, the run state) or a bug becomes a `failed` outcome with `cause: "internal"`: the model is never blamed for it.

```mermaid
flowchart TD
  start([runAgent input deps]) --> valid[assertValidLimits]
  valid --> top{signal aborted?}
  top -->|yes| cancelled[cancelled outcome]
  top -->|no| wall{wall clock exceeded?}
  wall -->|yes| limitWall[limit outcome: max_wall_clock]
  wall -->|no| call[callModel with the bounded transient retry]
  call --> kind{result}
  kind -->|answer| completed[completed outcome]
  kind -->|failed| failed[failed outcome: provider]
  kind -->|cancelled| cancelled
  kind -->|tool_calls| formed{well formed?}
  formed -->|no| malformed[failed outcome: malformed-response]
  formed -->|yes| rounds{rounds or executions over the limit?}
  rounds -->|yes| limitRound[limit outcome]
  rounds -->|no| abort2{signal aborted?}
  abort2 -->|yes| cancelled
  abort2 -->|no| store[store the round, tool_policy_check, tool_running]
  store --> each[next call]
  each --> guard{aborted or wall clock exceeded?}
  guard -->|aborted| cancelled
  guard -->|wall clock| limitWall
  guard -->|no| exec[events, execute through the pipeline, store the result row, tool.completed]
  exec --> afterExec{cancelled or aborted?}
  afterExec -->|yes| cancelled
  afterExec -->|no| more{more calls in the round?}
  more -->|yes| each
  more -->|no| finish[continuing_model, round plus 1, open a new placeholder]
  finish --> top
```

`malformed` and the internal failures are caught at one place each: `runToolRound` and `runAgent` wrap their bodies, so a thrown port error turns into `internalFailureOutcome`.

Run states used by one round, with the transition reasons that are new in this ADR:

```mermaid
stateDiagram-v2
  [*] --> model_running
  model_running --> tool_policy_check: tool_calls_requested
  tool_policy_check --> tool_running: tools_started
  tool_running --> continuing_model: tools_finished
  continuing_model --> tool_policy_check: tool_calls_requested
  model_running --> completed: answer_complete or limit_reached
  continuing_model --> completed: answer_complete or limit_reached
  completed --> [*]
```

All edges already existed in ADR-0020. `tool_policy_check` is a pass-through for now: the policy runs per call inside the pipeline, and the state is kept for P5, where it will be able to branch to `awaiting_approval`. A denied or rejected call does not skip `tool_running`, because the round is stored and executed as one unit. Failed, cancelled and interrupted are reachable from every transient state, so they are not drawn.

### Ports

The loop depends on `AgentLoopDeps` (Strategy and Adapter: everything is injected, the server provides adapters):

| Port                                          | Purpose                                                                                                                                                                         | Server adapter                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `ModelTurn.run({request, signal, messageId})` | One streamed model call into the open assistant message. Returns `answer`, `tool_calls`, `failed` (with `producedOutput`) or `cancelled`. Owns deltas and the text accumulator. | `createModelTurn` over `consumeStream` (`model-turn.ts`, `run-stream.ts`) |
| `ToolCatalog` (`get`, `listForModel`)         | The tools offered this turn, filtered by the granted permissions.                                                                                                               | The registry, or `NO_TOOLS_CATALOG`                                       |
| `ToolExecutor.execute(call, scope)`           | The pipeline of ADR-0022.                                                                                                                                                       | `createToolExecutor`, or `NO_TOOLS_EXECUTOR`                              |
| `TranscriptPort`                              | `openAssistantMessage`, `completeToolRound`, `appendToolResult`.                                                                                                                | `createLoopPorts` (`loop-ports.ts`)                                       |
| `RunStatePort.advance(next, reason)`          | Moves the run through the tool states. Throws on an illegal move.                                                                                                               | `createLoopPorts`, over the run tracker                                   |
| `LoopEvents`                                  | `assistantMessage`, `toolRequested`, `toolStarted`, `toolCompleted`. Deltas and terminal events stay with the turn and the server.                                              | `createLoopPorts`, over the run publisher                                 |
| `Clock`, `Scheduler`                          | Wall-clock check and the retry delay.                                                                                                                                           | System clock, `createRealScheduler`                                       |

`createLoopPorts` writes through first and then updates the `RunContext` mirror (`status`, `openMessageId`, `lastMessageId`), so `settle` always sees the real stored run status and the real open message. `agent-runtime` imports no server code. The server is the only place that wires the concrete adapters (`send-message.ts`, `create-chat-services.ts`, `start-server.ts`).

### Limits

Configured by environment variables, parsed in `apps/server/src/config/load-config.ts`, validated again by `assertValidLimits` when a run starts. Ranges are shared through `AGENT_LIMIT_RANGES`, so the config parser and the loop cannot drift.

| Variable                            | Default | Range                                                               | Meaning                                                                                                                             |
| ----------------------------------- | ------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `ANTON_AGENT_MAX_TOOL_ROUNDS`       | 8       | 1 to 32                                                             | Tool rounds one run may execute. A request for round N+1 is refused before anything is stored. The first model call is not a round. |
| `ANTON_AGENT_MAX_TOOL_EXECUTIONS`   | 16      | 1 to 128                                                            | Tool calls one run may hand to the executor, rejected ones included. A round whose calls would exceed it is refused as a whole.     |
| `ANTON_AGENT_MAX_WALL_CLOCK_MS`     | 300000  | 1000 to 600000                                                      | Soft total time of one run (see below).                                                                                             |
| `ANTON_AGENT_MAX_TRANSIENT_RETRIES` | 0       | 0 to 3                                                              | Re-sends of a model call that failed with a retryable error before any output. Per run, not per call.                               |
| `ANTON_TOOL_MAX_RESULT_CHARS`       | 20000   | 1 to 400000 (`MAX_CONFIGURED_TOOL_RESULT_CHARS` in `app-config.ts`) | Characters of one framed tool result sent to the model.                                                                             |
| `ANTON_RUN_RESULT_BUDGET_CHARS`     | 200000  | 1 to 2000000                                                        | Framed characters of all tool results of one run.                                                                                   |

The per-tool timeout is tool metadata (`timeoutMs`, ADR-0021), not a config variable. The ceiling of `ANTON_TOOL_MAX_RESULT_CHARS` is lowered from the registry's 1,000,000 to 400,000 (`MAX_CONFIGURED_TOOL_RESULT_CHARS`, `app-config.ts`) so that a stored tool-result row always fits the message size limit (`MAX_MESSAGE_JSON_LENGTH`): the framed text is stored as the tool message, and the message JSON escapes quotes and backslashes a second time (up to twice the length). `tool-result-ceiling.test.ts` is the proof. A result that did not fit would fail the run after the tool ran.

The defaults for rounds, executions and wall clock are guesses, not measurements. They need tuning after real runs.

Limits are applied whenever the server builds the chat service, with or without a registry. Without tools the model is offered nothing, so a run is one model call and the limits are inert.

**The wall-clock limit is soft.** It is checked between steps only: at the top of each loop pass and before each tool call. It cannot interrupt a model call or a running tool. The hard bounds are the per-tool `timeoutMs`, the gateway adapter's stream caps (60 s idle by default, 10 minutes total) and the run deadline `MAX_RUN_DURATION_MS` (11 minutes, `chat-limits.ts`), which aborts the run signal. The comment on `MAX_RUN_DURATION_MS` was written for a single model call ("just above the 10 minute stream cap"). With the loop it is the bound of the whole run, independent of how many calls it makes, and the soft wall-clock default (5 minutes) is below it. A run can therefore take up to the wall-clock limit plus one model call plus one tool call, but never more than 11 minutes.

### What a limit stop is

A limit stop ends the run as `completed` with `finishReason: "stop"`, transition reason `limit_reached` (the other completed reason is `answer_complete`), and the final assistant message metadata gets `limitReached: <kind>` where kind is `max_tool_rounds`, `max_tool_executions` or `max_wall_clock`. The final text is the model's last words (if any, cut to fit) followed by a fixed notice built by `buildLimitNotice` from fixed words and the configured numbers only, for example "I stopped because I reached the limit of 8 tool rounds. What I have so far is above." The loop makes no extra model call to explain, so nothing the model or a tool produced can reach the notice, the stop costs nothing, and it cannot loop. The text is cut at a code point so the whole message stays within the assistant text limit (`MAX_ASSISTANT_TEXT_LENGTH`, 100,000). The calls the model asked for in the refused round are not persisted and not executed.

Why `completed` and not `failed`: a limit is the system working as designed. The user gets a stored, readable answer (the partial work plus the reason), the run has a `completed` status and a finish reason, and clients need no new error code. A `failed` run would show an error banner for what is not an error, would need a new `RunErrorCode` (a breaking change for every client, ADR-0014) or a misleading existing one, and would hide the partial answer. The cost: the run row alone does not say "limit" except through the transition reason in `run_transitions`; the message metadata carries the kind. A `limit_reached` badge in the UI needs a run column and a migration, and is deferred.

### New transition reasons and events

Transition reasons added to the closed list: `tool_calls_requested`, `tools_started`, `tools_finished`, `limit_reached`.

Events added to the contract (version 1, types in `domain`, schemas in `shared`, strict objects): `tool.requested`, `tool.started`, `tool.completed`. Per call, in this order: requested, started, then after the pipeline returns, completed. Payloads carry facts only, never arguments, results or the provider call ID:

| Event            | Payload                                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| `tool.requested` | `messageId` (the assistant message of the round), `callOrdinal`, `toolId`    |
| `tool.started`   | `callOrdinal`, `toolId`                                                      |
| `tool.completed` | `callOrdinal`, `toolId`, `executionId` (`exec_...`), `durationMs`, `outcome` |

`outcome` mirrors the domain `ToolExecutionOutcome` (`succeeded` with `resultChars` and `truncated`, `rejected` with a reason, `failed` with a code, `timed_out`, `cancelled`). `callOrdinal` is the per-run integer of the idempotency key. `toolId` is the registry ID only for a tool that was offered in this turn, and null otherwise (an unknown or not-offered name is never echoed). The round text, if any, is published as `assistant.message` when the round is stored. The final answer and the terminal events are published by `settle`, as before. `run.failed` and `run.cancelled` carry `messageId` equal to the message still open at the end of the run, or null when none is open (for example a cancel during a tool call, when the round message is already settled). It is not "the last settled round".

The web client parses and ignores the three events for now (the activity UI is P3-08); they still advance `lastSeq`. A tool round that produced no text settles with an empty text, so the reducer and the history loader drop an empty complete assistant row instead of rendering an empty bubble.

### Retry rule

A model call is re-sent (same request, same placeholder, after `RETRY_DELAY_MS` of 1000 ms through the injected scheduler) only when all of these hold: the result is `failed`, the error is `retryable`, no output was produced (`producedOutput` is false: no text delta reached the client and no tool-call fragment arrived), and `retriesUsed < maxTransientRetries`. The default is 0, so retries are opt-in. Reason: the gateway adapter already retries (`IBM_GATEWAY_MAX_RETRIES`, default 2), and stacking a loop retry on top multiplies billed requests (3 adapter attempts times 2 loop attempts). An operator who wants loop-level retries sets the variable. Usage reported by a failed attempt is added to the run total, so billed tokens are not lost. A cancel during the delay ends the wait at once as `cancelled`.

**Tool calls are never retried.** A tool may have had a side effect, and the pipeline answers a repeated idempotency key with `duplicate_call`. Retrying is a model decision: it sees the result and may call again, which gets a new ordinal and counts against the limits.

### Malformed model behaviour

The following end the run as `failed` with the fixed code `malformed-response` (retryable false, never retried): a `tool_calls` finish with no calls; a response with tool calls when nothing was offered; a repeated provider call ID within a response or across the run; more than 32 calls in one response (`MAX_TOOL_CALLS_PER_TURN`); an empty text answer; a finish reason other than `stop`, `length` or `tool_calls`. Tool calls on a `stop` or `length` finish are ignored (ADR-0010). An unknown tool, bad arguments, a disabled tool or a denied permission are not malformed: the pipeline returns them to the model as tool results and the loop continues.

### Persisted transcript and prompt history

Per round the loop stores, in order:

1. The assistant message of the round, settled `complete` with its text and `toolCalls`. Metadata: `providerId`, `finishReason: "tool_calls"`, `round`, `usage`.
2. One `tool` message per call that was executed, `complete`, with the framed result text as content (still untrusted data inside the transcript). Metadata: `toolExecutionId`, `callOrdinal`, `outcome` (ids and statuses only).
3. A new streaming assistant placeholder for the next model call.

The final answer is a plain assistant row, as before.

An assistant message with tool calls and no text is sent to the gateway as `content: null`. This follows the OpenAI chat format, and Claude-backed gateways may reject empty text blocks. It is unverified against the real gateway (see Known unverified).

**Tool exchanges are excluded from prompt history in P3-04.** `buildHistory` keeps user rows, and assistant rows that are complete, have text and have no tool calls. An assistant row with tool calls and the tool rows after it are left out entirely. The final answer of a run that used tools is a plain row and stays. Reason: a half-kept exchange (a call without its result, or a result without its call) is rejected by providers, and the stored round can have fewer tool rows than calls (see risks). Inside one run the loop keeps its own message list, so the exchange is visible to the model until the run ends. P3-05 (context builder) re-includes whole exchanges as atomic units, only when every call of the round has its result row.

### Cancel, crash and settle

`settle` stays the only writer of the terminal state. The loop moves the run through `tool_policy_check`, `tool_running` and `continuing_model` only. Cancel is checked at the top of each pass, before a round is stored (so nothing half-written is left), before each tool call, and after each tool call returns (a tool that ends `cancelled` or a signal aborted meanwhile). No new tool starts after the signal aborts. A run cancelled between rounds is cancelled with the empty placeholder as its open message, which `settle` closes as `cancelled`. A cancel while a tool runs ends with no open message, so the `cancelled` message transition is skipped and the terminal event carries `messageId: null`.

The deadline (`MAX_RUN_DURATION_MS`) aborts the same signal. A `cancelled` outcome with the deadline flag is settled as `failed` with the retryable `timeout` code and the reason `deadline_exceeded`, as in P2.

Crash windows (the process dies, nothing can be published):

- Between `completeToolRound` and the tool results: the round is `complete` with calls, some or no tool rows exist, the run is in `tool_running`, a `tool_executions` row may be `running`.
- Between a finished round and the next placeholder: the run is in `continuing_model`, no streaming message.
- During a model call: a `streaming` placeholder and a transient run.

Startup reconciliation (ADR-0020, ADR-0022) handles all of them with no change: `tool_executions` `running` rows become `interrupted` first, then unfinished runs become `interrupted` with `server_restart`, then `streaming` messages become `failed`. Nothing is replayed. A tool whose row was `running` may or may not have done its work.

### Privacy

Events, logs and audit rows carry IDs, counts, enums and durations only. The loop logs run ID, round, call count, limit kind and an error class. It never logs arguments, results, text or the provider call ID. The limit notice contains fixed words and numbers only. Tool results are stored as framed untrusted data inside the conversation, which follows the conversation's retention.

### Wiring and dev tooling

`createChatService` takes the catalog, executor, limits, granted permissions and result budget. `main.ts` passes an empty production registry, so a production run sends no `tools` and makes one model call. The first real tools register in P3-07. The permission set is empty (default deny, P5 replaces it). `pnpm dev:fake` registers the harmless `dev.echo` tool (superseded by [ADR-0026](0026-first-native-tools.md): it is now `system.echo` in `apps/server/src/tools/system-echo.ts`, registered only by the dev entry; `main.ts` now registers `system.get_time`, excluded from the production build) and the scripted fake model reacts to `/echo <text>` (one tool call, then an answer) and `/loop` (a call in every round, to show a limit stop). `infrastructure/scripts/p3-04-tool-flow.sh` runs the flow with curl.

`run-outcome.ts` was removed: the outcome type now lives in the loop (`LoopOutcome`).

## Alternatives

- **A loop class with methods and inheritance.** Rejected: the state is one record and the steps are few. A function with an explicit state is easier to read and to test with scripted ports.
- **Limit stop as `failed`.** Rejected: see "What a limit stop is".
- **Ask the model to summarize at a limit.** Rejected: it is another billed call, can itself request tools, and puts model text in a system-owned message. The fixed notice is deterministic.
- **Retry in the loop only, and none in the adapter.** Rejected for now: the adapter retry exists, is conformance-tested and sits before the headers, where it is safe. The loop retry is kept as an opt-in for failures the adapter does not retry.
- **Retry default 1.** Rejected: stacking multiplies billed requests with the adapter's retries. Opt-in instead.
- **Persist tool exchanges into prompt history now.** Rejected for P3-04: the stored round can have fewer results than calls, and a window cut can split an exchange. The atomic-unit rule belongs to the context builder (P3-05).
- **A hard wall-clock limit that aborts the model call.** Rejected: the run deadline already does that, and aborting mid-stream throws away a partial answer. The soft check keeps a clean stop at a step boundary.
- **New `RunErrorCode` for limits or malformed output beyond `malformed-response`.** Rejected: a client-contract change with no need.
- **Run tools in parallel.** Rejected for now (spec asks sequential first): deterministic order, one budget, simple cancel.

## Consequences

- Easier: P3-05 builds context knowing the transcript shape. P3-07 registers real tools with no change to the loop. P3-08 renders the tool events. P5 branches `tool_policy_check` to `awaiting_approval` at one place.
- Easier: a limit stop is a normal, stored answer, so no client change is needed.
- Harder: a limit is visible only through the transition reason and message metadata. A UI badge needs a run column and a migration. `limitReached` is not in the message DTOs.
- Harder: the effective prompt window shrinks with tool use. `HISTORY_WINDOW_MESSAGES` (40) counts raw rows before filtering, so a long tool run pushes older user messages out of the window while the tool rows are then dropped. P3-05 must count after filtering.
- Follow-ups: P3-05 (atomic exchange inclusion, window over eligible rows), P3-08 (tool activity UI from `tool.*` events and stored rows), P5 (approvals, real permissions), a persisted lock or lease for a single server instance.

### Known residual risks

- A stored round can have fewer `tool` rows than calls after a cancel, a limit or a crash in the middle of the round. Any consumer of the transcript must include an exchange only when every call has its result (P3-05).
- The history window counts raw rows (see Consequences).
- A cancel between rounds leaves an empty `cancelled` placeholder row that clients must tolerate.
- An abandoned tool (ADR-0022) keeps running after the run ends.
- There is no guard against two server processes on one database file: a second process would reconcile and interrupt the first one's live runs. Unchanged since ADR-0020.
- The limit defaults are guesses and unmeasured.
- There is no UI for `limit_reached`.
- A run costs up to rounds plus one model calls, each billed, and the usage reported by the provider is summed. Streams report no usage today (ADR-0009), so the run total is often 0.

### Known unverified

Nothing in P3-04 was run against the real gateway or a real model. The behaviours below are assumptions, recorded as checks in [live-checks.md](../live-checks.md):

- An assistant message with tool calls and `content: null` is accepted, and a model continues after it.
- Several consecutive tool results (one per call of a parallel round) are accepted in the order stored.
- A stream that ends with `finish_reason: tool_calls` is mapped as the fixtures assume, and a stream that ends with `stop` while carrying tool calls is ignored as designed.
- Cancelling a run mid-tool stops upstream billing after the abort.
- Retry stacking: with `ANTON_AGENT_MAX_TRANSIENT_RETRIES` above 0 and the adapter's retries, the number of billed requests matches the expectation.
- Two user messages in a row (left by a failed turn) are accepted (an older open check, [ADR-0015](0015-send-message-use-case-and-run-lifecycle.md)).
- Whether a model follows the framed tool-result label is unobserved (ADR-0022).
