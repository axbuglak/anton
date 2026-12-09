import type { ChatRepositoryDeps } from "../repositories.js";
import { RepositoryError } from "../repository-errors.js";
import type { ToolExecution } from "../tool-execution.js";
import type {
  NewTerminalToolExecution,
  NewToolExecution,
  ToolExecutionCompletion,
  ToolExecutionFinish,
  ToolExecutionRepository,
} from "../tool-execution-repository.js";
import {
  assertValidNewTerminalToolExecution,
  assertValidNewToolExecution,
  assertValidToolExecutionFinish,
} from "../tool-execution-validation.js";

/** What the tool execution store needs to know about runs. SQLite enforces it with a foreign key. */
export interface ToolExecutionStoreLookups {
  runExists(runId: string): boolean;
}

function byIdAscending(first: ToolExecution, second: ToolExecution): number {
  return first.id < second.id ? -1 : 1;
}

/**
 * In-memory test double for the tool execution repository, with the same observable semantics
 * as the SQLite one. Every operation validates first and mutates last, so a thrown error leaves
 * the store untouched.
 */
export function createInMemoryToolExecutionRepository(
  deps: ChatRepositoryDeps,
  lookups: ToolExecutionStoreLookups,
): ToolExecutionRepository {
  const executions = new Map<string, ToolExecution>();
  const nowIso = (): string => deps.clock.now().toISOString();

  function store(execution: ToolExecution): ToolExecution {
    if (!lookups.runExists(execution.runId)) {
      throw new RepositoryError("run_not_found", execution.runId);
    }
    const keyTaken = [...executions.values()].some(
      ({ idempotencyKey }) => idempotencyKey === execution.idempotencyKey,
    );
    if (keyTaken) {
      throw new RepositoryError("duplicate_tool_execution");
    }
    if (executions.has(execution.id)) {
      throw new RepositoryError("invalid_tool_execution");
    }
    executions.set(execution.id, execution);
    return { ...execution };
  }

  function begin(input: NewToolExecution): ToolExecution {
    assertValidNewToolExecution(input);
    return store({
      id: input.id,
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      toolId: input.toolId,
      status: "running",
      rejectionReason: null,
      failureCode: null,
      argumentsHash: input.argumentsHash,
      resultChars: null,
      truncated: false,
      policy: input.policy ?? null,
      startedAt: nowIso(),
      completedAt: null,
    });
  }

  function recordTerminal(input: NewTerminalToolExecution): ToolExecution {
    assertValidNewTerminalToolExecution(input);
    const now = nowIso();
    const { outcome } = input;
    return store({
      id: input.id,
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      toolId: input.toolId,
      status: outcome.status,
      rejectionReason: outcome.status === "rejected" ? outcome.reason : null,
      failureCode: null,
      argumentsHash: input.argumentsHash,
      resultChars: null,
      truncated: false,
      policy: input.policy ?? null,
      startedAt: now,
      completedAt: now,
    });
  }

  function complete(id: string, finish: ToolExecutionFinish): ToolExecutionCompletion {
    assertValidToolExecutionFinish(finish);
    const current = executions.get(id);
    if (current === undefined) {
      throw new RepositoryError("tool_execution_not_found", id);
    }
    if (current.status !== "running") {
      return { outcome: "stale", actualStatus: current.status };
    }
    const updated: ToolExecution = {
      ...current,
      status: finish.status,
      failureCode: finish.status === "failed" ? finish.code : null,
      resultChars: finish.status === "succeeded" ? finish.resultChars : null,
      truncated: finish.status === "succeeded" && finish.truncated,
      completedAt: nowIso(),
    };
    executions.set(id, updated);
    return { outcome: "updated", execution: { ...updated } };
  }

  function listByRun(runId: string): readonly ToolExecution[] {
    if (!lookups.runExists(runId)) {
      throw new RepositoryError("run_not_found", runId);
    }
    return [...executions.values()]
      .filter((execution) => execution.runId === runId)
      .sort(
        (first, second) =>
          first.startedAt.localeCompare(second.startedAt) || byIdAscending(first, second),
      )
      .map((execution) => ({ ...execution }));
  }

  function interruptRunning(): readonly string[] {
    const now = nowIso();
    const running = [...executions.values()]
      .filter(({ status }) => status === "running")
      .sort(byIdAscending);
    for (const execution of running) {
      executions.set(execution.id, { ...execution, status: "interrupted", completedAt: now });
    }
    return running.map(({ id }) => id);
  }

  return {
    begin,
    recordTerminal,
    complete,
    get: (id) => {
      const execution = executions.get(id);
      return execution === undefined ? null : { ...execution };
    },
    listByRun,
    interruptRunning,
  };
}
