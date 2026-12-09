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
import type { AgentLoopDeps, BuiltContext, ContextStats, LoopOutcome } from "@anton/agent-runtime";
import {
  DEFAULT_CONVERSATION_TITLE,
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
import { createActiveRuns } from "./active-runs.js";
import type { ActiveRun } from "./active-runs.js";
import { SendMessageError } from "./chat-errors.js";
import { HISTORY_READ_ROWS, MAX_CONCURRENT_RUNS, MAX_RUN_DURATION_MS } from "./chat-limits.js";
import type {
  CancelRunResult,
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
      toolSelector.select({ runId, userText, grantedPermissions }),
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
  async function runInBackground(context: RunContext, request: ModelRequest): Promise<void> {
    // An object, because the timer callback sets it while TypeScript only sees the initial value.
    const deadline = { exceeded: false };
    context.cancelDeadline = scheduleTimeout(() => {
      deadline.exceeded = true;
      context.run.controller.abort();
    }, MAX_RUN_DURATION_MS);
    let outcome: LoopOutcome;
    try {
      outcome = await runAgent(
        {
          runId: context.run.runId,
          conversationId: context.run.conversationId,
          messages: request.messages,
          userText: context.userText,
          signal: context.run.controller.signal,
          startedAtMs: context.startedAtMs,
          initialMessageId: context.lastMessageId,
        },
        loopDeps(context),
      );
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
      logger,
      redactor,
      ...(deps.runResultBudgetChars === undefined
        ? {}
        : { resultBudgetChars: deps.runResultBudgetChars }),
      maxTextChars: MAX_ASSISTANT_TEXT_LENGTH,
    };
  }

  // A deadline abort looks like a user cancel to the loop, so it is told apart here. A run that
  // already finished on its own keeps its outcome.
  function deadlineFailure(cancelled: Extract<LoopOutcome, { kind: "cancelled" }>): LoopOutcome {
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
      return { outcome: "not_active" };
    }
    if (run.status === "running") {
      run.status = "cancelling";
      run.controller.abort();
    }
    return { outcome: "cancel_requested" };
  }

  function activeRunId(conversationId: string): string | null {
    return activeRuns.getByConversation(conversationId)?.runId ?? null;
  }

  // Runs end through the normal cancelled path while the bus is still open.
  async function shutdown(): Promise<void> {
    shuttingDown = true;
    activeRuns.abortAll();
    await activeRuns.idle();
  }

  return { sendMessage, cancelRun, activeRunId, shutdown, whenIdle: () => activeRuns.idle() };
}

interface PreparedRun {
  readonly request: ModelRequest;
  readonly contextMetadata: ContextMetadata;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
}

// Fixed: the build error is already logged by code, and this message reaches only the generic handler.
const CONTEXT_BUILD_FAILED_MESSAGE = "The prompt context could not be built.";

// The bus turned the run away, which is a capacity or shutdown problem and worth a retry.
const BUS_REFUSED_RUN_ERROR: RunError = safeRunError("unavailable", true);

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
