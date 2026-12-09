import { CorruptRowError } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { mapToolExecutionRow } from "./tool-execution-mapper.js";

const AT = "2026-01-01T00:00:00.000Z";
const HASH = "ab".repeat(32);

const RUNNING_ROW = {
  id: "exec_1",
  run_id: "run_1",
  idempotency_key: "run_1:1",
  tool_id: "notes.search",
  status: "running",
  rejection_reason: null,
  failure_code: null,
  arguments_hash: HASH,
  result_chars: null,
  truncated: 0,
  policy_decision: null,
  policy_reason: null,
  started_at: AT,
  completed_at: null,
};

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("mapToolExecutionRow", () => {
  it("maps a running row", () => {
    expect(mapToolExecutionRow(RUNNING_ROW)).toEqual({
      id: "exec_1",
      runId: "run_1",
      idempotencyKey: "run_1:1",
      toolId: "notes.search",
      status: "running",
      rejectionReason: null,
      failureCode: null,
      argumentsHash: HASH,
      resultChars: null,
      truncated: false,
      policy: null,
      startedAt: AT,
      completedAt: null,
    });
  });

  it("maps a stored policy decision and reason", () => {
    const row = {
      ...RUNNING_ROW,
      status: "rejected",
      rejection_reason: "policy_denied",
      completed_at: AT,
      policy_decision: "require_approval",
      policy_reason: "medium_risk_needs_approval",
    };

    expect(mapToolExecutionRow(row).policy).toEqual({
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    });
  });

  it.each([
    ["a decision without a reason", { policy_decision: "allow", policy_reason: null }],
    ["a reason without a decision", { policy_decision: null, policy_reason: "low_risk_allowed" }],
    ["an unknown reason", { policy_decision: "allow", policy_reason: "made_up" }],
    [
      "a deny on a row that is not rejected",
      { policy_decision: "deny", policy_reason: "medium_risk_denied" },
    ],
  ])("reports %s as corrupt", (_name, overrides) => {
    expect(() => mapToolExecutionRow({ ...RUNNING_ROW, ...overrides })).toThrow(CorruptRowError);
  });

  it("maps a succeeded row, turning the stored 0 or 1 into a boolean", () => {
    const succeeded = { ...RUNNING_ROW, status: "succeeded", result_chars: 7, completed_at: AT };

    expect(mapToolExecutionRow(succeeded)).toMatchObject({ resultChars: 7, truncated: false });
    expect(mapToolExecutionRow({ ...succeeded, truncated: 1 })).toMatchObject({ truncated: true });
  });

  it("maps a failed row and a rejected row", () => {
    expect(
      mapToolExecutionRow({
        ...RUNNING_ROW,
        status: "failed",
        failure_code: "tool_threw",
        completed_at: AT,
      }),
    ).toMatchObject({ status: "failed", failureCode: "tool_threw" });
    expect(
      mapToolExecutionRow({
        ...RUNNING_ROW,
        status: "rejected",
        rejection_reason: "unknown_tool",
        tool_id: null,
        arguments_hash: null,
        completed_at: AT,
      }),
    ).toMatchObject({ toolId: null, argumentsHash: null, rejectionReason: "unknown_tool" });
  });

  it("names the row and the column of a bad value", () => {
    const error = errorOf(() => mapToolExecutionRow({ ...RUNNING_ROW, status: "paused" }));

    expect(error).toBeInstanceOf(CorruptRowError);
    expect(error).toMatchObject({ rowId: "exec_1", column: "status" });
  });

  it.each([
    ["id", { id: "run_1" }],
    ["run_id", { run_id: "msg_1" }],
    ["idempotency_key", { idempotency_key: "" }],
    ["tool_id", { tool_id: "" }],
    ["rejection_reason", { rejection_reason: "because" }],
    ["failure_code", { failure_code: "because" }],
    ["arguments_hash", { arguments_hash: "AB".repeat(32) }],
    ["result_chars", { result_chars: -1 }],
    ["truncated", { truncated: 2 }],
    ["started_at", { started_at: "yesterday" }],
    ["completed_at", { completed_at: "yesterday" }],
  ])("rejects a bad %s", (column, override) => {
    const error = errorOf(() => mapToolExecutionRow({ ...RUNNING_ROW, ...override }));

    expect(error).toBeInstanceOf(CorruptRowError);
    expect(error).toMatchObject({ column });
    expect((error as Error).message).toMatch(/failed validation/);
  });

  it.each([
    ["completed_at", { completed_at: AT }],
    ["completed_at", { status: "timed_out" }],
    ["rejection_reason", { status: "rejected", completed_at: AT }],
    ["rejection_reason", { rejection_reason: "disabled" }],
    ["failure_code", { status: "failed", completed_at: AT }],
    ["failure_code", { failure_code: "tool_threw" }],
    ["result_chars", { status: "succeeded", completed_at: AT }],
    ["result_chars", { result_chars: 1 }],
    ["truncated", { truncated: 1 }],
    ["arguments_hash", { arguments_hash: null }],
    ["tool_id", { tool_id: null }],
  ])("reports an incoherent row as corrupt in %s", (column, override) => {
    const error = errorOf(() => mapToolExecutionRow({ ...RUNNING_ROW, ...override }));

    expect(error).toBeInstanceOf(CorruptRowError);
    expect(error).toMatchObject({ column });
  });
});
