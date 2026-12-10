import {
  ContextBuildError,
  DEFAULT_AGENT_LIMITS,
  buildContext,
  createHeuristicEstimator,
  createCatalogSelector,
  createRealScheduler,
  runAgent,
  toToolDefinitions,
} from "@anton/agent-runtime";
import type {
  AgentLoopDeps,
  AgentRunInput,
  BuiltContext,
  ContextStats,
  EndedOutcome,
  ResumeState,
} from "@anton/agent-runtime";
import {
  DEFAULT_CONVERSATION_TITLE,
  MAX_APPROVAL_SUMMARY_CHARS,
  EventBusError,
  RepositoryError,
  assistantMessage,
  userMessage,
} from "@anton/domain";
import type {
  ChatRepositories,
  Conversation,
  Message,
  NewRunSource,
  Permission,
  RunError,
  StoredMessage,
} from "@anton/domain";
import type { ModelRequest } from "@anton/model-providers";
import { MAX_ASSISTANT_TEXT_LENGTH, safeRunError } from "@anton/shared";
import { StaleRunError } from "./run-tracker.js";
import { createActiveRuns } from "./active-runs.js";
import type { ActiveRun } from "./active-runs.js";
import { SendMessageError } from "./chat-errors.js";
import { HISTORY_READ_ROWS, MAX_CONCURRENT_RUNS, MAX_RUN_DURATION_MS } from "./chat-limits.js";
import type {
  CancelRunResult,
  ResumeRunResult,
  ChatServiceDeps,
  ChatServiceWithIdle,
  SendMessageInput,
} from "./chat-service.js";
import { deriveConversationTitle } from "./derive-conversation-title.js";
import { describeError } from "./log-fields.js";
import { NO_TOOLS_CATALOG, NO_TOOLS_EXECUTOR, createLoopPorts } from "./loop-ports.js";
import { createModelTurn } from "./model-turn.js";
import { scheduleRealTimeout } from "./schedule-timeout.js";
import { createRunPublisher } from "./run-event-publisher.js";
import type { RunPublisher } from "./run-event-publisher.js";
import { createRunTracker } from "./run-tracker.js";
import { createRunSettler } from "./settle-run.js";
import type { ContextMetadata, RunContext } from "./settle-run.js";
import {
  NO_RETRIEVAL,
  isRetrievalActive,
  retrieveForRun,
  toRunSources,
} from "./retrieval-for-run.js";
import type { RunRetrieval } from "./retrieval-for-run.js";
import { rebuildRun } from "./resume-state.js";
import { validateUserText } from "./validate-user-text.js";

/**
 * Composes the use case as a closure over its injected dependencies. `whenIdle` resolves when no
 * run is active, for tests and shutdown.
 *
 * Flow of `sendMessage`: validate, claim the conversation slot, store the run (`received`),
 * persist the user message (`context_building`), build the prompt, persist an empty streaming
 * assistant message (`model_running`), publish `run.started`, then stream in the background.
 * Everything up to the background start is synchronous, so a rejected send has no live run and no
 * slot, and the client gets the run id only after `run.started` is on the bus. The run row is
 * persisted before each step it describes, and `settle` moves it to its terminal status.
 *
 * If a step after the run was stored fails, the run ends `failed` (reason `persist_failed`). The
 * user message stays stored: it was accepted input and the repositories have no delete.
 */
export function createChatService(deps: ChatServiceDeps): ChatServiceWithIdle {
  const { provider, repositories, bus, clock, ids, logger, systemPrompt, redactor } = deps;
  // One estimator for the service: it is pure and stateless.
  const estimateTokens = createHeuristicEstimator();
  const modelId = deps.modelId ?? null;
  // Without tools the loop makes one model call, exactly the single-shot flow of P2.
  const toolCatalog = deps.toolCatalog ?? NO_TOOLS_CATALOG;
  const toolExecutor = deps.toolExecutor ?? NO_TOOLS_EXECUTOR;
  // The same selector sizes the first request here and picks the tools in the loop, so round 1 matches.
  const toolSelector = deps.toolSelector ?? createCatalogSelector(toolCatalog);
  const agentLimits = deps.agentLimits ?? DEFAULT_AGENT_LIMITS;
  const grantedPermissions = deps.grantedPermissions ?? new Set<Permission>();
  const offerablePermissions = deps.offerablePermissions ?? grantedPermissions;
  const scheduleTimeout = deps.scheduleTimeout ?? scheduleRealTimeout;
  const scheduleRetry = deps.scheduleRetry ?? createRealScheduler();
  const activeRuns = createActiveRuns(MAX_CONCURRENT_RUNS);
  const runTracker = createRunTracker(repositories.runs, logger);
  let shuttingDown = false;
  const settle = createRunSettler({
    messages: repositories.messages,
    runTracker,
    activeRuns,
    providerId: provider.id,
    clock,
    logger,
    isShuttingDown: () => shuttingDown,
  });

  function sendMessage(input: SendMessageInput): { readonly runId: string } {
    if (shuttingDown) {
      throw new SendMessageError("shutting_down");
    }
    const text = validateUserText(input.text);
    const conversation = requireOpenConversation(repositories, input.conversationId);

    const runId = ids.next("run");
    const run = claimSlot(input.conversationId, runId);
    try {
      startRun(run, text, conversation);
    } catch (error) {
      activeRuns.release(runId);
      throw error;
    }
    return { runId };
  }

  function claimSlot(conversationId: string, runId: string): ActiveRun {
    const claimed = activeRuns.claim(conversationId, runId);
    if (claimed === "busy") {
      throw new SendMessageError("conversation_busy");
    }
    if (claimed === "full") {
      throw new SendMessageError("capacity_exceeded");
    }
    return claimed;
  }

  function startRun(run: ActiveRun, text: string, conversation: Conversation): void {
    const { conversationId, runId } = run;
    storeRun(conversationId, runId);

    let prepared: PreparedRun;
    try {
      prepared = prepareRun(run, text, conversation);
    } catch (error) {
      runTracker.tryFail(runId, "persist_failed", safeRunError("internal", false));
      throw error;
    }
    const { request, userMessageId, assistantMessageId, contextMetadata } = prepared;

    const stats = { deltaCount: 0 };
    const publisher = countDeltas(createRunPublisher(bus, { runId, conversationId }), stats);
    const context: RunContext = {
      run,
      contextMetadata,
      publisher,
      startedAtMs: clock.now().getTime(),
      userText: text,
      stats,
      status: "model_running",
      openMessageId: assistantMessageId,
      lastMessageId: assistantMessageId,
      settled: false,
      cancelDeadline: () => undefined,
    };
    announceStart(context, userMessageId);
    void runInBackground(context, request);
  }

  /**
   * Stores the run before anything it describes. The slot is already ours, so a run still active in
   * the database is an orphan: an earlier terminal write failed and left it transient. It is
   * interrupted once and the create retried, otherwise one failed write would lock the
   * conversation until the next restart.
   */
  function storeRun(conversationId: string, runId: string): void {
    const newRun = { id: runId, conversationId, providerId: provider.id, modelId };
    try {
      runTracker.begin(newRun);
      return;
    } catch (error) {
      if (!isRunAlreadyActive(error)) {
        throw error;
      }
    }
    const orphan = repositories.runs.findActiveByConversation(conversationId);
    // A run waiting for a decision is not an orphan: it survives restarts on purpose (ADR-0039).
    if (orphan?.status === "awaiting_approval") throw new SendMessageError("conversation_busy");
    const interrupted =
      orphan !== null &&
      runTracker.tryAdvance(orphan.id, {
        expected: orphan.status,
        next: "interrupted",
        reason: "orphaned_active_run",
      });
    if (!interrupted) {
      throw new SendMessageError("conversation_busy");
    }
    logger.warn({ runId, orphanRunId: orphan.id, conversationId }, "interrupted an orphaned run");
    runTracker.begin(newRun);
  }

  function prepareRun(run: ActiveRun, text: string, conversation: Conversation): PreparedRun {
    const { conversationId, runId } = run;
    const { messages } = repositories;

    const storedUserMessage = messages.append({
      conversationId,
      message: userMessage(text),
      status: "complete",
    });
    const userMessageId = storedUserMessage.id;
    runTracker.advance(runId, {
      expected: "received",
      next: "context_building",
      reason: "input_stored",
      userMessageId,
    });
    titleFromFirstMessage(conversation, storedUserMessage, text);
    // Read before the placeholder exists, so the history ends with the message just stored.
    const built = buildRunContext(
      runId,
      text,
      messages.listRecent(conversationId, HISTORY_READ_ROWS),
      conversation,
    );
    const assistantMessageId = messages.append({
      conversationId,
      message: assistantMessage(""),
      status: "streaming",
    }).id;
    try {
      runTracker.advance(runId, {
        expected: "context_building",
        next: "model_running",
        reason: "request_sent",
        assistantMessageId,
      });
      // Ids and hashes of what was injected, written as late as possible: right after the run
      // moved to `model_running`, just before the request is sent. It is its own transaction, so a
      // failure in `announceStart` afterwards can still leave sources listed for a request that was
      // never sent (ADR-0035). A failure here fails the run (persist_failed) after the user message
      // was stored, which is acceptable: the injection must not go unrecorded.
      if (built.sources !== null) repositories.runs.recordSources(runId, built.sources);
    } catch (error) {
      failPlaceholder(conversationId, assistantMessageId, runId);
      throw error;
    }
    return {
      request: { messages: built.messages },
      userMessageId,
      assistantMessageId,
      contextMetadata: built.metadata,
    };
  }

  /**
   * Builds the messages of round 1 once. The tools are listed the same way the loop lists them each
   * round, so the builder prices and decides on exactly what the model will be offered. A
   * `ContextBuildError` cannot happen (the user row was just stored and the budget is validated at
   * start-up), so it is an internal error with a fixed message, and `startRun` fails the run.
   */
  function buildRunContext(
    runId: string,
    userText: string,
    history: readonly StoredMessage[],
    conversation: Conversation,
  ): { messages: Message[]; metadata: ContextMetadata; sources: NewRunSource[] | null } {
    const offeredTools = toToolDefinitions(
      toolSelector.select({ runId, userText, grantedPermissions: offerablePermissions }),
    );
    // After the tool selection on purpose: the selector sees the user's text only, and nothing
    // retrieved can reach it, the system prompt or a tool description (ADR-0035).
    const retrieval = retrieveSafely(runId, history, conversation);
    let built: BuiltContext;
    try {
      built = buildContext(
        {
          systemPrompt: systemPrompt.text,
          history,
          retrieved: retrieval.items,
          retrievalSearched: retrieval.searched,
          ...(deps.retrieval === undefined
            ? {}
            : { retrievedBudgetShare: deps.retrieval.budgetShare }),
          offeredTools,
          budgetTokens: deps.contextBudgetTokens,
        },
        { estimateTokens },
      );
    } catch (error) {
      if (error instanceof ContextBuildError) {
        logger.error({ runId, errorCode: error.code }, "Context build failed.");
        // The cause is safe to carry: a ContextBuildError has a fixed message and a code, never input.
        throw new Error(CONTEXT_BUILD_FAILED_MESSAGE, { cause: error });
      }
      throw error;
    }
    logContextBuilt(runId, built.stats);
    const { stats } = built;
    return {
      sources: retrieval.searched ? toRunSources(retrieval, stats.retrievedItems) : null,
      messages: built.messages,
      metadata: {
        promptVersion: systemPrompt.versionId,
        estimatedInputTokens: stats.estimatedInputTokens,
        budgetTokens: stats.budgetTokens,
        turnsKept: stats.turnsKept,
        turnsDropped: stats.turnsDropped,
        toolExchangesKept: stats.toolExchangesKept,
      },
    };
  }

  /**
   * Retrieval is a help, not a requirement: a failing index must not stop the chat. The failure is
   * logged by its code only (never the query or a path) and the run goes on WITHOUT retrieval text.
   */
  function retrieveSafely(
    runId: string,
    history: readonly StoredMessage[],
    conversation: Conversation,
  ): RunRetrieval {
    if (!isRetrievalActive(deps.retrieval, conversation)) return NO_RETRIEVAL;
    try {
      return retrieveForRun(deps.retrieval, history);
    } catch (error) {
      logger.warn({ runId, ...describeError(error) }, "retrieval failed, continuing without it");
      return NO_RETRIEVAL;
    }
  }

  // Counts and the version id only: no content, no message ids, no tool names.
  function logContextBuilt(runId: string, stats: ContextStats): void {
    const fields = {
      runId,
      promptVersion: systemPrompt.versionId,
      estimatedInputTokens: stats.estimatedInputTokens,
      budgetTokens: stats.budgetTokens,
      turnsKept: stats.turnsKept,
      turnsDropped: stats.turnsDropped,
      toolExchangesKept: stats.toolExchangesKept,
      incompleteExchangesDropped: stats.incompleteExchangesDropped,
      slimTurns: stats.slimTurns,
      retrievedItems: stats.retrievedItems,
      overBudget: stats.overBudget,
    };
    logger.info(fields, "Context built.");
    if (stats.overBudget) {
      logger.warn(
        {
          runId,
          estimatedInputTokens: stats.estimatedInputTokens,
          budgetTokens: stats.budgetTokens,
        },
        "Context is over budget: the fixed parts and the current message exceed it.",
      );
    }
  }

  /**
   * Gives a conversation that still has the default title a title from its first message. A title
   * the user chose stays. Edge: a user who set "New conversation" by hand before the first message
   * cannot be told apart from the default, so that conversation is titled too.
   * A failed rename must never fail the send, so it is only logged (the error code, never text).
   */
  function titleFromFirstMessage(
    conversation: Conversation,
    stored: StoredMessage,
    text: string,
  ): void {
    if (stored.sequence !== 1 || conversation.title !== DEFAULT_CONVERSATION_TITLE) {
      return;
    }
    const title = deriveConversationTitle(text);
    if (title === null) {
      return;
    }
    try {
      repositories.conversations.rename(conversation.id, title);
    } catch (error) {
      logger.warn(
        { conversationId: conversation.id, ...describeError(error) },
        "setting the conversation title failed",
      );
    }
  }

  // The bus refuses a run before it exists (too many runs, closed). The placeholder and the run are
  // then failed so nothing stays `streaming` or active, and the send is rejected.
  function announceStart(context: RunContext, userMessageId: string): void {
    const { conversationId, runId } = context.run;
    try {
      context.publisher.started(userMessageId);
    } catch (error) {
      failPlaceholder(conversationId, context.lastMessageId, runId);
      if (!(error instanceof EventBusError)) {
        runTracker.tryFail(runId, "internal_error", safeRunError("internal", false));
        throw error;
      }
      runTracker.tryFail(runId, "bus_refused", BUS_REFUSED_RUN_ERROR);
      throw new SendMessageError(
        error.code === "bus_closed" ? "shutting_down" : "capacity_exceeded",
      );
    }
  }

  function failPlaceholder(conversationId: string, messageId: string, runId: string): void {
    try {
      repositories.messages.transitionStatus(conversationId, messageId, {
        expected: "streaming",
        next: "failed",
      });
    } catch (error) {
      logger.error({ runId, ...describeError(error) }, "failing placeholder failed");
    }
  }

  // Never rejects: every failure becomes an outcome, and `settle` frees the slot in any case.
  async function runInBackground(
    context: RunContext,
    request: ModelRequest,
    resume?: ResumeState,
  ): Promise<void> {
    // An object, because the timer callback sets it while TypeScript only sees the initial value.
    const deadline = { exceeded: false };
    context.cancelDeadline = scheduleTimeout(() => {
      deadline.exceeded = true;
      context.run.controller.abort();
    }, MAX_RUN_DURATION_MS);
    let outcome: EndedOutcome;
    try {
      const input: AgentRunInput = {
        runId: context.run.runId,
        conversationId: context.run.conversationId,
        messages: request.messages,
        userText: context.userText,
        signal: context.run.controller.signal,
        startedAtMs: context.startedAtMs,
        initialMessageId: context.lastMessageId,
        ...(resume === undefined ? {} : { resume }),
      };
      const loopOutcome = await runAgent(input, loopDeps(context));
      if (loopOutcome.kind === "awaiting_approval") {
        parkRun(context);
        // A cancel, deadline or shutdown abort that landed after the pause was stored must win:
        // nobody could stop a parked run otherwise (ADR-0039).
        if (context.run.controller.signal.aborted) {
          cancelPausedRun(context.run.runId);
        }
        return;
      }
      outcome = loopOutcome;
      // The run ended without a pause: an approval it created (cancel during policy, a limit)
      // must not stay open for a later decision to find.
      revokeOpenApprovals(context.run.runId);
    } catch (error) {
      // The loop reports every fault as an outcome, so a throw is a bug (or invalid limits). The
      // context still knows the open placeholder and the stored status for the failed settle.
      logger.error({ runId: context.run.runId, ...describeError(error) }, "agent loop failed");
      outcome = {
        kind: "failed",
        text: "",
        error: safeRunError("internal", false),
        cause: "internal",
        usage: null,
        openMessageId: context.openMessageId,
      };
    }
    if (deadline.exceeded && outcome.kind === "cancelled") {
      settle(context, deadlineFailure(outcome), "deadline");
      return;
    }
    settle(context, outcome);
  }

  /**
   * The run is paused and durable (`awaiting_approval` is stored). Nothing stays in memory: no
   * timer, no slot, no promise. The decision and `resumeRun` pick it up from storage.
   */
  function parkRun(context: RunContext): void {
    context.settled = true;
    context.cancelDeadline();
    activeRuns.release(context.run.runId);
    logger.info({ runId: context.run.runId }, "run paused for approval");
    // After the release: an in-process decider that reacts to the event finds the slot free.
    const payload = context.pendingApprovalEvent;
    if (payload === undefined) return;
    safePublish(context.run.runId, () => {
      context.publisher.approvalRequired(safeApprovalPayload(payload));
    });
    announceApproval(context.run.runId, payload);
  }

  // Separate from the publish above: a client that is not listening still gets told (P7-05).
  function announceApproval(
    runId: string,
    payload: { readonly approvalId: string; readonly toolId: string },
  ): void {
    try {
      deps.onApprovalRequired?.({ approvalId: payload.approvalId, toolId: payload.toolId });
    } catch (error) {
      logger.warn({ runId, ...describeError(error) }, "approval notification failed");
    }
  }

  function revokeOpenApprovals(runId: string): void {
    try {
      deps.approvalControl?.revokeOpen(runId);
    } catch (error) {
      logger.warn({ runId, ...describeError(error) }, "revoking open approvals failed");
    }
  }

  function loopDeps(context: RunContext): AgentLoopDeps {
    const { runId } = context.run;
    return {
      turn: createModelTurn({ provider, runId, publisher: context.publisher, logger }),
      catalog: toolCatalog,
      toolSelector,
      executor: toolExecutor,
      ...createLoopPorts({
        messages: repositories.messages,
        runTracker,
        providerId: provider.id,
        context,
      }),
      clock,
      schedule: scheduleRetry,
      limits: agentLimits,
      grantedPermissions,
      offerablePermissions,
      logger,
      ...(deps.audit === undefined ? {} : { audit: deps.audit }),
      redactor,
      ...(deps.runResultBudgetChars === undefined
        ? {}
        : { resultBudgetChars: deps.runResultBudgetChars }),
      maxTextChars: MAX_ASSISTANT_TEXT_LENGTH,
    };
  }

  // A deadline abort looks like a user cancel to the loop, so it is told apart here. A run that
  // already finished on its own keeps its outcome.
  function deadlineFailure(cancelled: Extract<EndedOutcome, { kind: "cancelled" }>): EndedOutcome {
    return {
      kind: "failed",
      text: cancelled.text,
      error: safeRunError("timeout", true),
      cause: "provider",
      usage: cancelled.usage,
      openMessageId: cancelled.openMessageId,
    };
  }

  function cancelRun(runId: string): CancelRunResult {
    const run = activeRuns.get(runId);
    if (run === undefined) {
      return cancelPausedRun(runId);
    }
    if (run.status === "running") {
      run.status = "cancelling";
      run.controller.abort();
    }
    return { outcome: "cancel_requested" };
  }

  function activeRunId(conversationId: string): string | null {
    const live = activeRuns.getByConversation(conversationId)?.runId;
    // A paused run holds no slot but is still the conversation's active run.
    return live ?? repositories.runs.findActiveByConversation(conversationId)?.id ?? null;
  }

  /**
   * Cancels a run that waits for a decision: one compare-and-swap from `awaiting_approval`, so it
   * cannot race a resume (the loser sees `stale`). The open approval is revoked, and the client
   * hears `approval.decided` (revoked) and `run.cancelled`.
   */
  function cancelPausedRun(runId: string): CancelRunResult {
    const run = repositories.runs.get(runId);
    if (run?.status !== "awaiting_approval") return { outcome: "not_active" };
    const moved = runTracker.tryAdvance(runId, {
      expected: "awaiting_approval",
      next: "cancelled",
      reason: "user_cancel",
    });
    if (!moved) return { outcome: "not_active" };
    const revoked = deps.approvalControl?.revokeOpen(runId) ?? [];
    const publisher = openPublisher(run.id, run.conversationId, run.userMessageId);
    for (const approvalId of revoked) {
      safePublish(runId, () => {
        publisher.approvalDecided({ approvalId, status: "revoked" });
      });
    }
    safePublish(runId, () => {
      publisher.cancelled(null);
    });
    return { outcome: "cancel_requested" };
  }

  /**
   * A publisher for a run whose events may be gone from the bus (a restart cleared it): the bus
   * insists a run starts with `run.started`, so it is published again from the stored user message.
   */
  function openPublisher(
    runId: string,
    conversationId: string,
    userMessageId: string | null,
  ): RunPublisher {
    const publisher = createRunPublisher(bus, { runId, conversationId });
    if (userMessageId === null) return publisher;
    return {
      ...publisher,
      approvalDecided: (payload) => {
        startIfUnknown(publisher, runId, userMessageId);
        publisher.approvalDecided(payload);
      },
      cancelled: (messageId) => {
        startIfUnknown(publisher, runId, userMessageId);
        publisher.cancelled(messageId);
      },
    };
  }

  function startIfUnknown(publisher: RunPublisher, runId: string, userMessageId: string): void {
    const probe = bus.subscribe(runId, { onEvent: () => undefined, onClose: () => undefined });
    if (probe.status === "unknown-run") {
      publisher.started(userMessageId);
      return;
    }
    if (probe.status === "subscribed") probe.subscription.unsubscribe();
  }

  function safePublish(runId: string, publish: () => void): void {
    try {
      publish();
    } catch (error) {
      logger.warn({ runId, ...describeError(error) }, "approval event publish failed");
    }
  }

  function resumeRun(runId: string): ResumeRunResult {
    if (shuttingDown) return { outcome: "not_resumable", reason: "shutting_down" };
    deps.approvalControl?.expireDue();
    const stored = repositories.runs.get(runId);
    if (stored === null) return { outcome: "not_resumable", reason: "not_found" };
    if (stored.status !== "awaiting_approval") {
      return { outcome: "not_resumable", reason: "not_awaiting" };
    }
    // Only a decided (or expired) approval lets the run go on. A pending one keeps waiting.
    const latest = repositories.approvals.listByRun(runId).at(-1);
    if (latest === undefined || latest.status === "pending") {
      return { outcome: "not_resumable", reason: "still_pending" };
    }
    const claimed = activeRuns.claim(stored.conversationId, runId);
    if (claimed === "busy" || claimed === "full")
      return { outcome: "not_resumable", reason: "busy" };
    try {
      return startResumed(claimed, stored.userMessageId);
    } catch (error) {
      logger.error({ runId, ...describeError(error) }, "resuming the run failed");
      failPausedRun(stored);
      return { outcome: "not_resumable", reason: "unreadable" };
    }
  }

  /**
   * A run that cannot continue ends cleanly: open approvals are revoked, the run is failed with a
   * fixed code, clients get a terminal `run.failed` (no content), and the slot is freed so the
   * conversation is not left busy.
   */
  function failPausedRun(stored: {
    id: string;
    conversationId: string;
    userMessageId: string | null;
  }): void {
    const runId = stored.id;
    revokeOpenApprovals(runId);
    const failure = safeRunError("internal", false);
    runTracker.tryFail(runId, "internal_error", failure);
    activeRuns.release(runId);
    const publisher = openPublisher(runId, stored.conversationId, stored.userMessageId);
    safePublish(runId, () => {
      publisher.failed(null, failure);
    });
  }

  /**
   * The rows from the run's own user message to the end, plus the older history the context
   * needs. Read by sequence from the user message, not by a fixed window of the newest rows, so a
   * long paused round cannot push the user message out of reach.
   */
  function readRunRows(conversationId: string, userMessageId: string | null): StoredMessage[] {
    const recent = [...repositories.messages.listRecent(conversationId, HISTORY_READ_ROWS)];
    if (userMessageId === null || recent.some((row) => row.id === userMessageId)) return recent;
    const user = repositories.messages.get(conversationId, userMessageId);
    if (user === null) return recent;
    const rows: StoredMessage[] = [];
    let cursor: string | undefined;
    do {
      const page = repositories.messages.list(
        conversationId,
        cursor === undefined ? { limit: HISTORY_READ_ROWS } : { limit: HISTORY_READ_ROWS, cursor },
      );
      rows.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && rows.length < MAX_RESUME_ROWS);
    return rows.filter((row) => row.sequence <= user.sequence + MAX_RESUME_ROWS);
  }

  function startResumed(run: ActiveRun, userMessageId: string | null): ResumeRunResult {
    const { conversationId, runId } = run;
    const rows = readRunRows(conversationId, userMessageId);
    const rebuilt = userMessageId === null ? undefined : rebuildRun(rows, userMessageId);
    const userRow = rows.find((row) => row.id === userMessageId);
    if (rebuilt === undefined || userRow === undefined || userRow.message.role !== "user") {
      failPausedRun({ id: runId, conversationId, userMessageId });
      return { outcome: "not_resumable", reason: "unreadable" };
    }
    // The compare-and-swap that makes a double resume execute once: only one caller moves the run.
    try {
      runTracker.advance(runId, {
        expected: "awaiting_approval",
        next: "tool_running",
        reason: "approval_resumed",
      });
    } catch (error) {
      activeRuns.release(runId);
      if (error instanceof StaleRunError)
        return { outcome: "not_resumable", reason: "not_awaiting" };
      throw error;
    }
    const userText = userRow.message.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    const offered = toToolDefinitions(
      toolSelector.select({ runId, userText, grantedPermissions: offerablePermissions }),
    );
    const built = buildContext(
      {
        systemPrompt: systemPrompt.text,
        history: rebuilt.history,
        retrieved: [],
        offeredTools: offered,
        budgetTokens: deps.contextBudgetTokens,
      },
      { estimateTokens },
    );
    const stats = { deltaCount: 0 };
    const publisher = countDeltas(openPublisher(runId, conversationId, userMessageId), stats);
    const context: RunContext = {
      run,
      contextMetadata: {
        promptVersion: systemPrompt.versionId,
        estimatedInputTokens: built.stats.estimatedInputTokens,
        budgetTokens: built.stats.budgetTokens,
        turnsKept: built.stats.turnsKept,
        turnsDropped: built.stats.turnsDropped,
        toolExchangesKept: built.stats.toolExchangesKept,
      },
      publisher,
      // A fresh wall-clock window: the time spent waiting for a person is not the loop's time.
      startedAtMs: clock.now().getTime(),
      userText,
      stats,
      status: "tool_running",
      openMessageId: null,
      lastMessageId: rebuilt.resume.roundMessageId,
      settled: false,
      cancelDeadline: () => undefined,
    };
    safePublish(runId, () => {
      startIfUnknown(publisher, runId, userRow.id);
    });
    void runInBackground(
      context,
      { messages: [...built.messages, ...rebuilt.roundMessages] },
      rebuilt.resume,
    );
    return { outcome: "resumed" };
  }

  // Runs end through the normal cancelled path while the bus is still open.
  async function shutdown(): Promise<void> {
    shuttingDown = true;
    activeRuns.abortAll();
    await activeRuns.idle();
  }

  return {
    sendMessage,
    cancelRun,
    resumeRun,
    activeRunId,
    shutdown,
    whenIdle: () => activeRuns.idle(),
  };
}

interface PreparedRun {
  readonly request: ModelRequest;
  readonly contextMetadata: ContextMetadata;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
}

/** Most rows read to rebuild one paused run when its user message is older than the window. */
const MAX_RESUME_ROWS = 1_000;

// Fixed: the build error is already logged by code, and this message reaches only the generic handler.
const CONTEXT_BUILD_FAILED_MESSAGE = "The prompt context could not be built.";

// The bus turned the run away, which is a capacity or shutdown problem and worth a retry.
const BUS_REFUSED_RUN_ERROR: RunError = safeRunError("unavailable", true);

/**
 * The summary is built to fit the event schema, but the event is the one thing a client cannot
 * recover from (an invalid frame ends its stream), so the text is cleaned again at the last step:
 * controls and bidi characters become spaces and the length is capped.
 */
export function safeApprovalPayload<T extends { readonly summary: string }>(payload: T): T {
  const cleaned = Array.from(payload.summary, (char) =>
    isControlOrBidiCodePoint(char.codePointAt(0) ?? 0) ? " " : char,
  )
    .join("")
    .slice(0, MAX_APPROVAL_SUMMARY_CHARS)
    .trim();
  return { ...payload, summary: cleaned === "" ? "Approval needed" : cleaned };
}

const CLEANED_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];

function isControlOrBidiCodePoint(codePoint: number): boolean {
  return CLEANED_CODE_POINT_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high);
}

function isRunAlreadyActive(error: unknown): boolean {
  return error instanceof RepositoryError && error.code === "run_already_active";
}

function requireOpenConversation(
  repositories: ChatRepositories,
  conversationId: string,
): Conversation {
  const conversation = repositories.conversations.get(conversationId);
  if (conversation === null) {
    throw new SendMessageError("conversation_not_found");
  }
  if (conversation.archivedAt !== null) {
    throw new SendMessageError("conversation_archived");
  }
  return conversation;
}

function countDeltas(publisher: RunPublisher, stats: { deltaCount: number }): RunPublisher {
  return {
    ...publisher,
    delta: (messageId, text, onPublished) => {
      publisher.delta(messageId, text, (piece) => {
        stats.deltaCount += 1;
        onPublished?.(piece);
      });
    },
  };
}
