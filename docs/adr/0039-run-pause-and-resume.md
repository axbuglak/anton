# ADR-0039: Run pause and resume on approval

- Status: Accepted
- Date: 2026-12-10

## Context

P5-01 made `require_approval` a hard stop and P5-02 built approval records with no caller. P5-03 connects them: a call that needs the user's decision pauses the run durably, and a later decision continues it, even across a restart (spec 6.4, 6.5, 18.3, FR-006). The constraints stay: the model proposes and the application decides, an approval is bound to the exact tool and the canonical argument hash, single use, with expiry, and no argument or note text goes into rows, events or logs.

ADR-0037 and ADR-0038 left binding requirements for this PRD: tighten the run-state rule, construct the service in the composition root with the repositories' clock and ids, hash only through `hashToolCall`, never wrap `consumeAndBeginExecution` in a transaction, never widen the blanket grant, and close the `memory.remember` existence oracle. All of them are met here.

## Decision

### Pause

- New run edge `tool_running -> awaiting_approval` (reason `approval_required`). The domain table, the spec list in `run.test.ts` (now 34 edges, every pair tested) and the storage CHECKs agree. `awaiting_approval` already existed in the status list and the SQL, so **no migration was needed**: transition reasons are free text of 1 to 64 characters in SQL, and the closed list lives in `domain`.
- The tool executor has a second entry, `executeOrPause`. A call that policy sends to approval returns `ToolAwaitingApproval` (a pending approval, no execution row, nothing run) instead of a rejection. The old `execute` keeps the hard stop. Without an approval gate both behave as before.
- The loop persists the run state first, then publishes `approval.required`, then returns a new outcome `awaiting_approval`. The server then releases the run's slot, the deadline timer and every promise: nothing is held open. The round's assistant message is already settled and earlier tool results are stored.
- Events `approval.required` (approval id, call ordinal, tool id, risk, the server summary, expiry) and `approval.decided` (approval id, status `approved`, `rejected`, `expired` or `revoked`) are in the event contract with strict schemas. Neither carries arguments, a note text or a memory text, and neither is terminal. The summary is untrusted display text and the schema refuses control and bidi characters.

### The port

`agent-runtime` cannot import `@anton/policy` (ADR-0037), so it defines `ApprovalGate` (`request`, `lookup`, `consume`). `apps/server/src/approval/approval-gate.ts` implements it over `ApprovalService`, and **every hash an approval binds to is computed there through `hashToolCall`**, never through the pipeline's own `hashArguments`. The service is built once in `createApprovalStack` (composition root only) with the same clock and `IdGenerator` as the repositories, and the declared summaries: `obsidian.create` (folder as `short_text`, body as `length`) and `memory.remember` (category and topic as `enum`, content as `length`).

### Resume is the same entry point

`runAgent` takes an optional `resume` input and, when it is set, first finishes the round the run paused in, then enters the ordinary loop. There is no second loop. `resumeRun(runId)` in the chat service:

1. expires overdue approvals (injected clock);
2. refuses unless the run is `awaiting_approval` and its newest approval is no longer `pending` (decided, expired or revoked);
3. claims the conversation slot;
4. **moves the run `awaiting_approval -> tool_running` with one compare-and-swap** (reason `approval_resumed`). Two concurrent resumers have exactly one winner: the loser sees `stale` and gets `not_resumable`. This CAS, not a timer or a lock, is what makes a double resume safe;
5. rebuilds the state from storage only: the history up to the user message, the settled round message, the calls of that round that have no stored result, the number of stored results and rounds (so call ordinals and limits continue), and the usage the provider reported. `rebuildRun` is pure and returns nothing for rows that do not describe a paused round, and the caller then fails the run closed;
6. starts the loop in the background.

The first pending call is the one the approval was for (`resumedFromApproval` on its scope, set from persisted state, never from model text). The pipeline re-runs every check (resolve, parse, enabled, permissions, policy), then looks the approval up for exactly this tool and these parsed arguments by hash, and the final guard consumes it **in place of `begin`**: the gate's `consume` verifies (tool, hash in constant time, status `approved`, expiry, tool enabled, permissions unchanged) and calls `consumeAndBeginExecution`, one transaction of its own. A `duplicate_tool_execution` becomes `duplicate_call` and is never retried. Calls after the first in the same round follow the normal path (they may pause again).

`declined` (rejected or revoked) and `expired` give the model fixed texts ("The user declined this action..." and "The approval ... expired..."), recorded as `policy_denied` rejections, and the loop continues. No other detail reaches the model.

### The run-state rule (tightened)

`decide` requires the run to be `awaiting_approval`. `consumeAndBeginExecution` requires `tool_running`, the status the resumed run is in; a run that is still paused, or that ended, refuses with `run_not_active`. Both repositories (SQLite and in-memory) and the contract tests were changed together. `revoke` and `expire` still work in any state. `stale` from `decide` means nothing changed and is never read as decidable; `decideApproval` maps `not_found` and a repository fault to failures, never success.

### The per-call grant (never the blanket grant)

`files.write` and `memory.write` stay out of every run's grant. They are **offered** (so the model can ask) and **per-call grantable**:

- The permission step lets a tool through whose only missing permissions are per-call grantable, and marks the draft `pendingGrant`. Any other missing permission is `permission_denied`, as before.
- A policy outcome of `allow` on a `pendingGrant` draft is **denied** (`permission_denied`). A policy file with `tools["obsidian.create"] = "allow"` or `mediumRisk: "allow"` therefore does not make the tool run: a grant is not an approval, as ADR-0037 already stated. The conservative reading is kept and documented.
- The only way such a call starts is the approved path: policy returned `require_approval`, the call is the resumed one, the gate finds an approval for this exact tool and hash that stands `approved`, and the final guard consumes it atomically with the execution start. The approval is single use and the execution is bound to it, so the "grant" lasts for that one execution. A second identical call in the same run needs its own approval (tested).
- Without an approval gate the per-call list is ignored and the tool stays `permission_denied`. The model has no tool, argument or event that decides, reads or claims an approval, and cannot trigger a resume.

### Startup and the expiry sweep

`interruptUnfinished` now covers `RECONCILED_RUN_STATUSES` (every transient status except `awaiting_approval`): a run that waits for a person survives a restart, a run that was executing is `interrupted` and its tool call `interrupted`, and nothing is replayed. A paused run is not an orphan: a new send into its conversation is `conversation_busy` and the orphan self-heal skips it. `listAwaitingApproval` lists the paused runs.

`sweepExpiredApprovals` (use case) calls `expireDue`, publishes `approval.decided` (expired) for each id and calls `resumeRun` for every paused run, so a run whose approval lapsed continues with "expired" instead of waiting forever. It runs at startup and on an unref'd 30 second timer in the composition root, and tests drive it with the injected clock (no sleeps). `resumeRun` also expires on access. The timer is cleared at shutdown.

### The application-level decision

`decideApproval(approvalId, decision, actor)` is the use case P5-04 puts HTTP in front of: `ApprovalService.decide`, then `approval.decided`, then `resumeRun`. The actor is supplied by the caller (the session in P5-04), never by the model, and no tool reaches it. There is no HTTP route, no bulk approve and no approve-all. `cancelRun` on a paused run is one compare-and-swap `awaiting_approval -> cancelled`, revokes the open approvals and publishes `approval.decided` (revoked) and `run.cancelled`; after that a decision is `stale`.

### The existence oracle on `memory.remember`

The tool returns **one text** for `saved`, `already_exists` and `rejected_before` ("handed to the application ... not you: do not tell the user it is stored as fact") with no id and no review status, and nothing is stored for the last two. A first version answered `rejected_before` with the `topic_denied` refusal, which still told the model that this exact text had been rejected (a refusal where a topic-free text would be accepted), so review changed it to the success text. Refusals that depend on this request alone (topic, secret-looking text, size, per-run limit) keep their own texts. What the user sees about the memory is the approval summary and the memory view, not the model's context. The summary shows the category, the topic and a length, so it does not leak the text either; P5-04 shows the exact arguments from the paused call.

### Persistence and privacy

Rows hold ids, hashes, statuses and reason codes only. The approved execution row stores no policy decision (only an `allow` row may run), and its approval row, linked to the execution, is the audit of why it ran. A test puts a secret-looking string in the arguments and asserts it appears in no row, event or log except the note the approved tool writes.

## Alternatives

- **A separate resume code path**: rejected, it would drift. `runAgent` with a `resume` input is the one loop.
- **Hold the paused run in memory with a promise**: rejected. It would not survive a restart and would hold a slot and a timer.
- **Add `files.write` and `memory.write` to the blanket grant and rely on policy**: rejected, it breaks default deny: a policy file could then make the tools run without a person.
- **Let a policy `allow` run a tool whose permission is missing**: rejected, see above.
- **Consume the approval when the user decides**: rejected. The approval must be consumed together with the execution start, in one transaction, or a crash could lose the call or run it without an approval.
- **A new run status for "resumed"**: rejected. `tool_running` is the truth: the call is about to run, and the repository can require it.
- **A lock around resume**: rejected, the run-state compare-and-swap is atomic in SQL and needs nothing else.
- **A migration for the new reasons**: not needed, see above.

## Consequences

- The default install still cannot write a note or save a memory: the model's call pauses, and nothing happens until a person decides. P5-04 adds the API and the UI. Until then `decideApproval` is the only way, and it is not exposed over HTTP.
- A run can stay `awaiting_approval` for as long as an approval is valid (10 minutes by default, 1 hour at most), then continues with "expired". The conversation is busy meanwhile.
- A resumed run gets a fresh wall-clock window and a rebuilt request: the history is rebuilt with the token budget, so a very long history may drop older turns (the same rule as a new message). Retrieval is not repeated on resume (the sources of the run were recorded when it started).
- `search_tools` discovery state is not persisted, so after a restart the tools the paused calls named are added to the offered set for the resumed round (the pipeline still checks that each is enabled and permitted).
- Existing tests that decided or consumed on a run that was not paused were updated, on purpose, to move the run through `awaiting_approval` and `tool_running` as the loop does. No assertion was removed. The tests that stood in for approval with a policy-file `allow` were kept where they prove the user's explicit choice (`memory.remember`) and replaced by real approvals for the write path.
- `ApprovalService.expireDue` now returns the ids (it returned a count), so the sweep can publish and resume.
- Not verified: the real gateway with a paused tool call (live check pending, `docs/live-checks.md`), a real user decision, and a kill of the real server while a run waits. Events for a run whose buffer is gone after a restart start again with `run.started` (a client reloads the run from storage).
- Known limits: the pause holds one call at a time, and further calls of a round run only after its decision; expiry uses the clock of one process; the web UI ignores the two new events until P5-04.

## Review follow-ups (same PRD)

Fixed after an adversarial review, with tests:

- **A cancel that lands while the call is being paused wins.** The loop checks the abort signal before storing the pause and returns a cancelled outcome. The server revokes any approval a run that ended without pausing created, and cancels the run if the abort lands right after the pause was stored (deadline and shutdown included). A later decision cannot bring such a run back.
- **Offered tools on resume.** The resumed round may name the tools the selector offers now plus the tool of the paused call only. Sibling calls of tools the model was not offered are `unknown_tool`, as in a normal run. No column was added: the paused call is the only one that was admitted before the pause.
- **Resilience.** One run that cannot be resumed does not stop the sweep; a throw never escapes a timer callback or aborts startup; `decideApproval` reports the committed decision with `resumed: false` if the resume throws; the sweep timer is cleared on a failed start. The sweep opens no bus run for a finished or unknown run (it would never get a terminal event).
- **No reuse of an old approved row.** A retried identical call (the non-resume path) revokes an open `approved` row of the same tool and hash and gets a fresh pending approval. Only the resume path may use an approved row.
- **A resume that cannot be rebuilt fails cleanly.** Open approvals are revoked, the run is `failed` with a fixed code, clients get a terminal `run.failed` (no content) and the conversation is free. The rows are read by cursor from the run's own user message (bounded), not from a fixed window of the newest rows.
- **In-process deciders.** `approval.required` is published after the run's slot is released, and still after the stored `awaiting_approval`, so a decider in this process that reacts to the event can resume at once instead of meeting a busy slot.
- **Summary safety.** The summary is cleaned again at the last step before publishing (controls and bidi to spaces, capped, fixed fallback) so the strict event schema can never reject it. The client also skips an `approval.*` frame that does not validate instead of ending the stream.
- **Web.** The chat has an `awaiting_approval` run state (linked to the shared status list by a type assertion): set by `approval.required`, cleared by `approval.decided`, announced as "Waiting for your approval", with the call row showing the same words instead of a spinner, Stop available and sending blocked. A 404 on the stream of a run that the server still holds as paused (the event buffer is gone after a restart) keeps the run attached and waiting instead of ending as failed. A reloaded history shows the paused call as waiting. There are no approve buttons: that is P5-04.

Documented, not changed:

- **A resumed run gets a fresh wall-clock window.** This is intended: the time a person takes to decide is not loop time, and the wait is bounded by the approval lifetime (1 hour at most). The 11-minute run deadline timer is also re-armed per resume. Both are human-gated: a resume only happens after a person decided or an approval expired.
- **Retrieval is not repeated after a resume.** The sources of the run were recorded when it started; the resumed request carries the history and the paused round only.
- **Informed consent is limited until P5-04.** The approval card shows the server summary (folder, sizes, category and topic), not the note or memory text. P5-04 must show the exact arguments from the paused call before a decision can be called informed. Until then `decideApproval` has no HTTP route.
- **In-process decide timing.** Decisions taken in this process are synchronous with the sweep and the resume; two processes are not supported (one clock, one process).
- **Offered ids are not persisted.** After a restart the selector decides what is offered, plus the paused call's tool. A tool that was only offered through `search_tools` discovery before the restart is therefore offered again only for the paused call itself.
