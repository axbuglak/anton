import {
  DEFAULT_CONVERSATION_TITLE,
  EventBusError,
  assistantMessage,
  systemMessage,
  userMessage,
} from "@anton/domain";
import type { ChatRepositories, Conversation, StoredMessage } from "@anton/domain";
import type { ModelRequest } from "@anton/model-providers";
import { safeRunError } from "@anton/shared";
import { createActiveRuns } from "./active-runs.js";
import type { ActiveRun } from "./active-runs.js";
import { SendMessageError } from "./chat-errors.js";
import {
  HISTORY_WINDOW_MESSAGES,
  MAX_CONCURRENT_RUNS,
  MAX_RUN_DURATION_MS,
} from "./chat-limits.js";
import type {
  CancelRunResult,
  ChatServiceDeps,
  ChatServiceWithIdle,
  SendMessageInput,
} from "./chat-service.js";
import { deriveConversationTitle } from "./derive-conversation-title.js";
import { buildHistory } from "./history-window.js";
import { describeError } from "./log-fields.js";
import { scheduleRealTimeout } from "./schedule-timeout.js";
import { createRunPublisher } from "./run-event-publisher.js";
import type { RunPublisher } from "./run-event-publisher.js";
import type { RunOutcome } from "./run-outcome.js";
import { consumeStream } from "./run-stream.js";
import { createRunSettler } from "./settle-run.js";
import type { RunContext } from "./settle-run.js";
import { SYSTEM_PROMPT } from "./system-prompt.js";
import { validateUserText } from "./validate-user-text.js";

/**
 * Composes the use case as a closure over its injected dependencies. `whenIdle` resolves when no
 * run is active, for tests and shutdown.
 *
 * Flow of `sendMessage`: validate, claim the conversation slot, persist the user message, build
 * the prompt, persist an empty streaming assistant message, publish `run.started`, then stream in
 * the background. Everything up to the background start is synchronous, so a rejected send has
 * no run and no slot, and the client gets the run id only after `run.started` is on the bus.
 *
 * If a step after the user message fails (history read, placeholder write), the user message
 * stays stored: it was accepted input and the repositories have no delete.
 */
export function createChatService(deps: ChatServiceDeps): ChatServiceWithIdle {
  const { provider, repositories, bus, clock, ids, logger } = deps;
  const scheduleTimeout = deps.scheduleTimeout ?? scheduleRealTimeout;
  const activeRuns = createActiveRuns(MAX_CONCURRENT_RUNS);
  const settle = createRunSettler({
    messages: repositories.messages,
    activeRuns,
    providerId: provider.id,
    clock,
    logger,
  });
  let shuttingDown = false;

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
    const { messages } = repositories;

    const storedUserMessage = messages.append({
      conversationId,
      message: userMessage(text),
      status: "complete",
    });
    const userMessageId = storedUserMessage.id;
    titleFromFirstMessage(conversation, storedUserMessage, text);
    // Read before the placeholder exists, so the history ends with the message just stored.
    const history = buildHistory(messages.listRecent(conversationId, HISTORY_WINDOW_MESSAGES));
    const request: ModelRequest = { messages: [systemMessage(SYSTEM_PROMPT), ...history] };
    const assistantMessageId = messages.append({
      conversationId,
      message: assistantMessage(""),
      status: "streaming",
    }).id;

    const stats = { deltaCount: 0 };
    const publisher = countDeltas(
      createRunPublisher(bus, { runId, conversationId, assistantMessageId }),
      stats,
    );
    const context: RunContext = {
      run,
      assistantMessageId,
      publisher,
      startedAtMs: clock.now().getTime(),
      stats,
      settled: false,
      cancelDeadline: () => undefined,
    };
    announceStart(context, userMessageId);
    void runInBackground(context, request);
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

  // The bus refuses a run before it exists (too many runs, closed). The placeholder is then
  // failed so no message stays `streaming`, and the send is rejected.
  function announceStart(context: RunContext, userMessageId: string): void {
    try {
      context.publisher.started(userMessageId);
    } catch (error) {
      failPlaceholder(context);
      if (!(error instanceof EventBusError)) {
        throw error;
      }
      throw new SendMessageError(
        error.code === "bus_closed" ? "shutting_down" : "capacity_exceeded",
      );
    }
  }

  function failPlaceholder(context: RunContext): void {
    try {
      repositories.messages.transitionStatus(
        context.run.conversationId,
        context.assistantMessageId,
        {
          expected: "streaming",
          next: "failed",
        },
      );
    } catch (error) {
      logger.error(
        { runId: context.run.runId, ...describeError(error) },
        "failing placeholder failed",
      );
    }
  }

  // Never rejects: every failure becomes an outcome, and `settle` frees the slot in any case.
  async function runInBackground(context: RunContext, request: ModelRequest): Promise<void> {
    const accumulator = { text: "" };
    // An object, because the timer callback sets it while TypeScript only sees the initial value.
    const deadline = { exceeded: false };
    context.cancelDeadline = scheduleTimeout(() => {
      deadline.exceeded = true;
      context.run.controller.abort();
    }, MAX_RUN_DURATION_MS);
    let outcome: RunOutcome;
    try {
      outcome = await consumeStream({
        provider,
        request,
        signal: context.run.controller.signal,
        requestId: context.run.runId,
        publisher: context.publisher,
        logger,
        accumulator,
      });
    } catch (error) {
      logger.error({ runId: context.run.runId, ...describeError(error) }, "run stream failed");
      outcome = { kind: "failed", text: accumulator.text, error: safeRunError("internal", false) };
    }
    settle(context, deadline.exceeded ? deadlineExceeded(outcome) : outcome);
  }

  // A deadline abort looks like a user cancel to the stream, so it is told apart here. A run that
  // already finished on its own keeps its outcome.
  function deadlineExceeded(outcome: RunOutcome): RunOutcome {
    return outcome.kind === "cancelled"
      ? { kind: "failed", text: outcome.text, error: safeRunError("timeout", true) }
      : outcome;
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
    delta: (text, onPublished) => {
      publisher.delta(text, (piece) => {
        stats.deltaCount += 1;
        onPublished?.(piece);
      });
    },
  };
}
