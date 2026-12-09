import { RepositoryError } from "@anton/domain";
import type {
  NewTerminalToolExecution,
  NewToolExecution,
  ToolExecution,
  ToolExecutionCompletion,
  ToolExecutionFinish,
  ToolExecutionRepository,
} from "@anton/domain";

const FIXED_TIME = "2026-12-03T10:00:00.000Z";

export interface FakeRepositoryFaults {
  failBegin?: Error;
  failRecordTerminal?: Error;
  failComplete?: Error;
}

/** Test double owned by this package's tests, so they do not depend on the persistence work. */
export interface FakeToolExecutionRepository extends ToolExecutionRepository {
  readonly rows: ToolExecution[];
  readonly faults: FakeRepositoryFaults;
}

export function createFakeToolExecutionRepository(): FakeToolExecutionRepository {
  const rows: ToolExecution[] = [];
  const faults: FakeRepositoryFaults = {};

  function insert(row: ToolExecution): ToolExecution {
    if (rows.some((existing) => existing.idempotencyKey === row.idempotencyKey)) {
      throw new RepositoryError("duplicate_tool_execution");
    }
    rows.push(row);
    return row;
  }

  return {
    rows,
    faults,
    begin(input: NewToolExecution) {
      if (faults.failBegin !== undefined) throw faults.failBegin;
      return insert({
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
        startedAt: FIXED_TIME,
        completedAt: null,
      });
    },
    recordTerminal(input: NewTerminalToolExecution) {
      if (faults.failRecordTerminal !== undefined) throw faults.failRecordTerminal;
      const { outcome } = input;
      return insert({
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
        startedAt: FIXED_TIME,
        completedAt: FIXED_TIME,
      });
    },
    complete(id: string, finish: ToolExecutionFinish): ToolExecutionCompletion {
      if (faults.failComplete !== undefined) throw faults.failComplete;
      const index = rows.findIndex((row) => row.id === id);
      const current = rows[index];
      if (current === undefined) throw new RepositoryError("tool_execution_not_found");
      if (current.status !== "running") return { outcome: "stale", actualStatus: current.status };
      const updated: ToolExecution = {
        ...current,
        status: finish.status,
        failureCode: finish.status === "failed" ? finish.code : null,
        resultChars: finish.status === "succeeded" ? finish.resultChars : null,
        truncated: finish.status === "succeeded" ? finish.truncated : false,
        completedAt: FIXED_TIME,
      };
      rows[index] = updated;
      return { outcome: "updated", execution: updated };
    },
    get: (id) => rows.find((row) => row.id === id) ?? null,
    listByRun: (runId) => rows.filter((row) => row.runId === runId),
    interruptRunning: () => [],
  };
}
