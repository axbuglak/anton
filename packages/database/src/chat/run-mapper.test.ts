import { CorruptRowError } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { mapRunRow, mapTransitionRow } from "./run-mapper.js";

const AT = "2026-01-01T00:00:00.000Z";

const BASE_ROW = {
  id: "run_1",
  conversation_id: "conv_1",
  status: "received",
  provider_id: "fake",
  model_id: null,
  user_message_id: null,
  assistant_message_id: null,
  started_at: AT,
  updated_at: AT,
  completed_at: null,
  error_code: null,
  error_retryable: null,
  finish_reason: null,
  input_tokens: null,
  output_tokens: null,
  cost_usd: null,
};

describe("mapRunRow", () => {
  it("maps a fresh run", () => {
    expect(mapRunRow(BASE_ROW)).toEqual({
      id: "run_1",
      conversationId: "conv_1",
      status: "received",
      providerId: "fake",
      modelId: null,
      userMessageId: null,
      assistantMessageId: null,
      startedAt: AT,
      updatedAt: AT,
      completedAt: null,
      errorCode: null,
      errorRetryable: null,
      finishReason: null,
      usage: null,
    });
  });

  it("maps a failed run, turning the stored 0 or 1 into a boolean", () => {
    const failed = { ...BASE_ROW, status: "failed", completed_at: AT, error_code: "timeout" };

    expect(mapRunRow({ ...failed, error_retryable: 1 })).toMatchObject({
      errorCode: "timeout",
      errorRetryable: true,
    });
    expect(mapRunRow({ ...failed, error_retryable: 0 })).toMatchObject({ errorRetryable: false });
  });

  it("maps usage with and without a cost", () => {
    const completed = {
      ...BASE_ROW,
      status: "completed",
      completed_at: AT,
      input_tokens: 3,
      output_tokens: 4,
    };

    expect(mapRunRow(completed).usage).toEqual({ inputTokens: 3, outputTokens: 4 });
    expect(mapRunRow({ ...completed, cost_usd: 0.25 }).usage).toEqual({
      inputTokens: 3,
      outputTokens: 4,
      costUsd: 0.25,
    });
  });

  it("names the row and the column of a bad value", () => {
    const error = (() => {
      try {
        mapRunRow({ ...BASE_ROW, status: "paused" });
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(CorruptRowError);
    expect(error).toMatchObject({ rowId: "run_1", column: "status" });
  });
});

describe("mapTransitionRow", () => {
  const ROW = {
    id: "run_1",
    sequence: 2,
    from_status: "received",
    to_status: "context_building",
    at: AT,
    reason: "input_stored",
  };

  it("maps a history row, with a null from on the first one", () => {
    expect(mapTransitionRow(ROW)).toEqual({
      runId: "run_1",
      sequence: 2,
      from: "received",
      to: "context_building",
      at: AT,
      reason: "input_stored",
    });
    expect(mapTransitionRow({ ...ROW, sequence: 1, from_status: null }).from).toBeNull();
  });

  it.each([
    ["sequence", { sequence: 0 }],
    ["to_status", { to_status: "paused" }],
    ["reason", { reason: "because" }],
    ["at", { at: "yesterday" }],
  ])("rejects a bad %s", (column, override) => {
    expect(() => mapTransitionRow({ ...ROW, ...override })).toThrow(CorruptRowError);
    expect(() => mapTransitionRow({ ...ROW, ...override })).toThrow(/failed validation/);
    expect(column).toBeTruthy();
  });
});
