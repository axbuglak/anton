import { describe, expect, it } from "vitest";
import { RepositoryError } from "./repository-errors.js";
import {
  assertValidNewTerminalToolExecution,
  assertValidNewToolExecution,
  assertValidToolExecutionFinish,
} from "./tool-execution-validation.js";

const HASH = "ab".repeat(32);
const HOSTILE = "SECRET-validation-marker";

const STARTED = {
  id: "exec_1",
  runId: "run_1",
  idempotencyKey: "run_1:1",
  toolId: "notes.search",
  argumentsHash: HASH,
};

const CANCELLED = { ...STARTED, outcome: { status: "cancelled" } };

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectInvalid(action: () => unknown): void {
  const error = errorOf(action);
  expect(error).toBeInstanceOf(RepositoryError);
  expect(error).toMatchObject({ code: "invalid_tool_execution" });
  expect((error as Error).message).not.toContain(HOSTILE);
}

describe("assertValidNewToolExecution", () => {
  it("accepts a started call", () => {
    expect(() => {
      assertValidNewToolExecution(STARTED);
    }).not.toThrow();
  });

  it.each([
    ["null", null],
    ["text", "exec_1"],
    ["an id from another table", { ...STARTED, id: "msg_1" }],
    ["an id with a newline", { ...STARTED, id: `exec_${HOSTILE}\n` }],
    ["an id over 64 characters", { ...STARTED, id: `exec_${"a".repeat(65)}` }],
    ["a key with a space", { ...STARTED, idempotencyKey: `run_1 ${HOSTILE}` }],
    ["a key over 100 characters", { ...STARTED, idempotencyKey: "k".repeat(101) }],
    ["a tool with a capital", { ...STARTED, toolId: "Notes" }],
    ["a tool starting with a digit", { ...STARTED, toolId: "1notes" }],
    ["a tool of 65 characters", { ...STARTED, toolId: "a".repeat(65) }],
    ["a missing tool", { ...STARTED, toolId: undefined }],
    ["a hash with a capital", { ...STARTED, argumentsHash: "AB".repeat(32) }],
    ["a hash of 63 characters", { ...STARTED, argumentsHash: HASH.slice(1) }],
    ["a missing hash", { ...STARTED, argumentsHash: undefined }],
  ])("rejects %s", (_label, input) => {
    expectInvalid(() => {
      assertValidNewToolExecution(input as never);
    });
  });
});

describe("assertValidNewTerminalToolExecution", () => {
  it.each([
    ["a cancelled call", CANCELLED],
    [
      "a rejection with a hash",
      { ...STARTED, outcome: { status: "rejected", reason: "disabled" } },
    ],
    [
      "a rejection before validation",
      {
        ...STARTED,
        argumentsHash: null,
        outcome: { status: "rejected", reason: "invalid_arguments" },
      },
    ],
    [
      "an unknown tool",
      {
        ...STARTED,
        toolId: null,
        argumentsHash: null,
        outcome: { status: "rejected", reason: "unknown_tool" },
      },
    ],
  ])("accepts %s", (_label, input) => {
    expect(() => {
      assertValidNewTerminalToolExecution(input as never);
    }).not.toThrow();
  });

  it.each([
    ["a cancelled call without a hash", { ...CANCELLED, argumentsHash: null }],
    ["a cancelled call without a tool", { ...CANCELLED, toolId: null }],
    ["a rejection without a reason", { ...STARTED, outcome: { status: "rejected" } }],
    [
      "a rejection with an unknown reason",
      { ...STARTED, outcome: { status: "rejected", reason: HOSTILE } },
    ],
    [
      "a missing tool for another reason",
      {
        ...STARTED,
        toolId: null,
        argumentsHash: null,
        outcome: { status: "rejected", reason: "disabled" },
      },
    ],
    [
      "a hash on an unknown tool",
      { ...STARTED, toolId: null, outcome: { status: "rejected", reason: "unknown_tool" } },
    ],
    [
      "an extra field on the outcome",
      { ...STARTED, outcome: { status: "cancelled", reason: "x" } },
    ],
    ["a succeeded outcome", { ...STARTED, outcome: { status: "succeeded" } }],
    ["the outcome status constructor", { ...STARTED, outcome: { status: "constructor" } }],
    ["the outcome status __proto__", { ...STARTED, outcome: { status: "__proto__" } }],
    ["the outcome status toString", { ...STARTED, outcome: { status: "toString" } }],
    ["no outcome", STARTED],
    ["an array as outcome", { ...STARTED, outcome: [] }],
  ])("rejects %s", (_label, input) => {
    expectInvalid(() => {
      assertValidNewTerminalToolExecution(input as never);
    });
  });
});

describe("assertValidToolExecutionFinish", () => {
  it.each([
    ["succeeded", { status: "succeeded", resultChars: 0, truncated: false }],
    ["succeeded and truncated", { status: "succeeded", resultChars: 9, truncated: true }],
    ["failed", { status: "failed", code: "output_too_large" }],
    ["timed out", { status: "timed_out" }],
    ["cancelled", { status: "cancelled" }],
  ])("accepts %s", (_label, finish) => {
    expect(() => {
      assertValidToolExecutionFinish(finish as never);
    }).not.toThrow();
  });

  it.each([
    ["a negative size", { status: "succeeded", resultChars: -1, truncated: false }],
    ["a fractional size", { status: "succeeded", resultChars: 0.5, truncated: false }],
    ["an infinite size", { status: "succeeded", resultChars: Infinity, truncated: false }],
    ["an unsafe integer size", { status: "succeeded", resultChars: 2 ** 53, truncated: false }],
    ["a missing flag", { status: "succeeded", resultChars: 1 }],
    ["a missing code", { status: "failed" }],
    ["an unknown code", { status: "failed", code: HOSTILE }],
    ["a stray field", { status: "timed_out", resultChars: 1 }],
    ["rejected", { status: "rejected", reason: "disabled" }],
    ["the status constructor", { status: "constructor" }],
    ["the status __proto__", { status: "__proto__" }],
    ["the status toString", { status: "toString" }],
    ["interrupted", { status: "interrupted" }],
    ["running", { status: "running" }],
    ["null", null],
    ["an array", []],
  ])("rejects %s", (_label, finish) => {
    expectInvalid(() => {
      assertValidToolExecutionFinish(finish as never);
    });
  });
});
