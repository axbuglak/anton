import type { Message } from "../messages.js";
import type { ChatRepositoryDeps } from "../repositories.js";
import { RepositoryError } from "../repository-errors.js";
import type { NewRun, Run, RunChange, RunStatus, RunTransitionRecord } from "../run.js";
import {
  RECONCILED_RUN_STATUSES,
  TRANSIENT_RUN_STATUSES,
  assertRunTransition,
  isTerminalRunStatus,
} from "../run.js";
import type { RunRepository } from "../run-repository.js";
import type { NewRunSource, RunSource } from "../retrieval.js";
import {
  assertValidNewRun,
  assertValidRunChange,
  assertValidRunSources,
} from "../run-validation.js";

const FIRST_SEQUENCE = 1;

/**
 * What the run store needs to know about the rest of the chat store. SQLite enforces
 * these with foreign keys and the in-memory store has to ask.
 */
export interface RunStoreLookups {
  conversationExists(conversationId: string): boolean;
  /** The role of the message, or null when it does not exist in that conversation. */
  messageRoleInConversation(messageId: string, conversationId: string): Message["role"] | null;
}

function copyRun(run: Run): Run {
  return { ...run, usage: run.usage === null ? null : { ...run.usage } };
}

/** A run waiting for a person survives a restart (ADR-0039): everything else was executing. */
function isReconciled(status: RunStatus): boolean {
  return (RECONCILED_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

function isTransient(status: RunStatus): boolean {
  return (TRANSIENT_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

/**
 * In-memory test double for the run repository, with the same observable semantics
 * as the SQLite one. Every operation validates first and mutates last, so a thrown
 * error leaves the stores untouched, like a rolled-back transaction.
 */
export function createInMemoryRunRepository(
  deps: ChatRepositoryDeps,
  lookups: RunStoreLookups,
): RunRepository {
  const runs = new Map<string, Run>();
  const histories = new Map<string, RunTransitionRecord[]>();
  const sources = new Map<string, RunSource[]>();
  const nowIso = (): string => deps.clock.now().toISOString();

  function findActive(conversationId: string): Run | null {
    for (const run of runs.values()) {
      if (run.conversationId === conversationId && isTransient(run.status)) {
        return run;
      }
    }
    return null;
  }

  function appendHistory(
    runId: string,
    from: RunStatus | null,
    to: RunStatus,
    at: string,
    reason: RunTransitionRecord["reason"],
  ): void {
    const history = histories.get(runId) ?? [];
    history.push({ runId, sequence: history.length + FIRST_SEQUENCE, from, to, at, reason });
    histories.set(runId, history);
  }

  function create(input: NewRun): Run {
    assertValidNewRun(input);
    if (!lookups.conversationExists(input.conversationId)) {
      throw new RepositoryError("conversation_not_found", input.conversationId);
    }
    if (runs.has(input.id)) {
      throw new RepositoryError("invalid_run");
    }
    if (findActive(input.conversationId) !== null) {
      throw new RepositoryError("run_already_active");
    }
    const now = nowIso();
    const run: Run = {
      id: input.id,
      conversationId: input.conversationId,
      status: "received",
      providerId: input.providerId,
      modelId: input.modelId,
      userMessageId: null,
      assistantMessageId: null,
      startedAt: now,
      updatedAt: now,
      completedAt: null,
      errorCode: null,
      errorRetryable: null,
      finishReason: null,
      usage: null,
    };
    runs.set(run.id, run);
    appendHistory(run.id, null, "received", now, "accepted");
    return copyRun(run);
  }

  function requireRun(runId: string): Run {
    const run = runs.get(runId);
    if (run === undefined) {
      throw new RepositoryError("run_not_found", runId);
    }
    return run;
  }

  function assertLinkable(run: Run, change: RunChange): void {
    const links = [
      { messageId: change.userMessageId, role: "user" },
      { messageId: change.assistantMessageId, role: "assistant" },
    ] as const;
    for (const { messageId, role } of links) {
      if (
        messageId !== undefined &&
        lookups.messageRoleInConversation(messageId, run.conversationId) !== role
      ) {
        throw new RepositoryError("invalid_run");
      }
    }
  }

  function applyChange(run: Run, change: RunChange, now: string): Run {
    const terminal = isTerminalRunStatus(change.next);
    const { usage } = change;
    return {
      ...run,
      status: change.next,
      updatedAt: now,
      completedAt: terminal ? now : null,
      errorCode: change.error?.code ?? null,
      errorRetryable: change.error?.retryable ?? null,
      finishReason: change.finishReason ?? null,
      usage:
        usage === undefined
          ? null
          : {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
            },
      userMessageId: run.userMessageId ?? change.userMessageId ?? null,
      assistantMessageId: run.assistantMessageId ?? change.assistantMessageId ?? null,
    };
  }

  // The check order is part of the contract and the SQLite repository uses the same
  // one: invalid_run, run_not_found, illegal_run_transition, stale, then invalid_run
  // again for a message link that is not a message of this conversation.
  function transition(runId: string, change: RunChange) {
    assertValidRunChange(change);
    const run = requireRun(runId);
    assertRunTransition(change.expected, change.next);
    if (run.status !== change.expected) {
      return { outcome: "stale", actualStatus: run.status } as const;
    }
    assertLinkable(run, change);
    const now = nowIso();
    const updated = applyChange(run, change, now);
    runs.set(runId, updated);
    appendHistory(runId, change.expected, change.next, now, change.reason);
    return { outcome: "updated", run: copyRun(updated) } as const;
  }

  function interruptUnfinished(): readonly string[] {
    const now = nowIso();
    // Ordered by id, like the SQLite repository.
    const unfinished = [...runs.values()]
      .filter((run) => isReconciled(run.status))
      .sort((first, second) => (first.id < second.id ? -1 : 1));
    for (const run of unfinished) {
      runs.set(run.id, { ...run, status: "interrupted", updatedAt: now, completedAt: now });
      appendHistory(run.id, run.status, "interrupted", now, "server_restart");
    }
    return unfinished.map(({ id }) => id);
  }

  return {
    create,
    get: (id) => {
      const run = runs.get(id);
      return run === undefined ? null : copyRun(run);
    },
    transition,
    listTransitions: (runId) => {
      requireRun(runId);
      return (histories.get(runId) ?? []).map((record) => ({ ...record }));
    },
    findActiveByConversation: (conversationId) => {
      const run = findActive(conversationId);
      return run === null ? null : copyRun(run);
    },
    interruptUnfinished,
    listAwaitingApproval: () =>
      [...runs.values()]
        .filter((run) => run.status === "awaiting_approval")
        .sort((first, second) =>
          first.startedAt === second.startedAt
            ? first.id < second.id
              ? -1
              : 1
            : first.startedAt < second.startedAt
              ? -1
              : 1,
        )
        .map(copyRun),
    recordSources(runId, entries: readonly NewRunSource[]) {
      assertValidRunSources(entries);
      requireRun(runId);
      if (sources.has(runId)) throw new RepositoryError("invalid_run");
      sources.set(
        runId,
        entries.map((entry, index) => ({ ...entry, runId, ordinal: index + FIRST_SEQUENCE })),
      );
    },
    listSources(runId) {
      requireRun(runId);
      return (sources.get(runId) ?? []).map((entry) => ({ ...entry }));
    },
  };
}
