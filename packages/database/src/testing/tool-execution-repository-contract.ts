import {
  RepositoryError,
  TOOL_EXECUTION_STATUSES,
  TOOL_FAILURE_CODES,
  TOOL_REJECTION_REASONS,
  type ChatRepositories,
  type ChatRepositoryDeps,
  type RepositoryErrorCode,
  type Run,
  type ToolExecution,
  type ToolExecutionCompletion,
  type ToolExecutionFinish,
  type ToolExecutionStatus,
} from "@anton/domain";
import { describe, expect, it } from "vitest";
import { createTestClock, createTestIds, type TestClock } from "./chat-repository-contract.js";

const HOSTILE = "SECRET-tool-execution-marker";
const TOOL_ID = "notes.search";
const HASH = "a".repeat(64);
const OTHER_HASH = "0123456789abcdef".repeat(4);

interface Fixture {
  readonly repos: ChatRepositories;
  readonly clock: TestClock;
}

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectCode(action: () => unknown, code: RepositoryErrorCode): void {
  const error = errorOf(action);
  expect(error).toBeInstanceOf(RepositoryError);
  expect(error).toMatchObject({ code });
}

function updatedExecution(result: ToolExecutionCompletion): ToolExecution {
  expect(result.outcome).toBe("updated");
  if (result.outcome !== "updated") {
    throw new Error("unreachable: asserted above");
  }
  return result.execution;
}

/**
 * Runs the behavioral contract of the tool execution repository. Every implementation
 * (SQLite, in-memory fake) must pass the same cases.
 */
export function runToolExecutionRepositoryContract(
  name: string,
  makeRepositories: (deps: ChatRepositoryDeps) => ChatRepositories,
): void {
  function setup(): Fixture {
    const clock = createTestClock();
    return { repos: makeRepositories({ clock, ids: createTestIds() }), clock };
  }

  let counter = 0;
  function nextNumber(): string {
    counter += 1;
    return String(counter).padStart(6, "0");
  }

  function createRun(fixture: Fixture): Run {
    const conversation = fixture.repos.conversations.create({});
    return fixture.repos.runs.create({
      id: `run_${nextNumber()}`,
      conversationId: conversation.id,
      providerId: "fake",
      modelId: null,
    });
  }

  /** A valid `begin` input. Each call gets a fresh id and key unless overridden. */
  function newExecution(run: Run, override: Record<string, unknown> = {}) {
    const number = nextNumber();
    return {
      id: `exec_${number}`,
      runId: run.id,
      idempotencyKey: `${run.id}:${number}`,
      toolId: TOOL_ID,
      argumentsHash: HASH,
      ...override,
    };
  }

  function newTerminal(run: Run, outcome: Record<string, unknown>, override = {}) {
    const number = nextNumber();
    return {
      id: `exec_${number}`,
      runId: run.id,
      idempotencyKey: `${run.id}:${number}`,
      toolId: TOOL_ID,
      argumentsHash: HASH,
      outcome,
      ...override,
    };
  }

  function begin(fixture: Fixture, run: Run, override: Record<string, unknown> = {}) {
    return fixture.repos.toolExecutions.begin(newExecution(run, override));
  }

  function record(fixture: Fixture, run: Run, outcome: Record<string, unknown>, override = {}) {
    return fixture.repos.toolExecutions.recordTerminal(
      newTerminal(run, outcome, override) as never,
    );
  }

  /** A stored execution in each status. */
  function executionIn(fixture: Fixture, run: Run, status: ToolExecutionStatus): ToolExecution {
    const { toolExecutions } = fixture.repos;
    switch (status) {
      case "running":
        return begin(fixture, run);
      case "rejected":
        return record(fixture, run, { status: "rejected", reason: "policy_denied" });
      case "cancelled":
        return record(fixture, run, { status: "cancelled" });
      case "interrupted": {
        const started = begin(fixture, run);
        toolExecutions.interruptRunning();
        return toolExecutions.get(started.id) as ToolExecution;
      }
      case "succeeded":
        return updatedExecution(
          toolExecutions.complete(begin(fixture, run).id, {
            status: "succeeded",
            resultChars: 5,
            truncated: false,
          }),
        );
      case "failed":
        return updatedExecution(
          toolExecutions.complete(begin(fixture, run).id, { status: "failed", code: "tool_threw" }),
        );
      case "timed_out":
        return updatedExecution(
          toolExecutions.complete(begin(fixture, run).id, { status: "timed_out" }),
        );
    }
  }

  describe(`tool execution repository contract: ${name}`, () => {
    describe("begin", () => {
      it("stores a running row with the tool, the hash and no completion", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const input = newExecution(run);

        const stored = fixture.repos.toolExecutions.begin(input);

        expect(stored).toEqual({
          id: input.id,
          runId: run.id,
          idempotencyKey: input.idempotencyKey,
          toolId: TOOL_ID,
          status: "running",
          rejectionReason: null,
          failureCode: null,
          argumentsHash: HASH,
          resultChars: null,
          truncated: false,
          policy: null,
          startedAt: fixture.clock.now().toISOString(),
          completedAt: null,
        });
        expect(fixture.repos.toolExecutions.get(stored.id)).toEqual(stored);
      });

      it.each([
        ["an id without the exec prefix", { id: "run_000001" }],
        ["an id with hostile characters", { id: `exec_${HOSTILE}\n` }],
        ["an id that is not text", { id: 5 }],
        ["a run id without the run prefix", { runId: "conv_000001" }],
        ["an empty key", { idempotencyKey: "" }],
        ["a key over 100 characters", { idempotencyKey: `run_1:${"9".repeat(100)}` }],
        ["a key with spaces", { idempotencyKey: `run_1:${HOSTILE} 1` }],
        ["a key that is not text", { idempotencyKey: 7 }],
        ["no tool", { toolId: null }],
        ["an empty tool", { toolId: "" }],
        ["a tool over 64 characters", { toolId: "a".repeat(65) }],
        ["an uppercase tool", { toolId: "Notes.Search" }],
        ["a tool with hostile characters", { toolId: `a.${HOSTILE}` }],
        ["no hash", { argumentsHash: null }],
        ["a short hash", { argumentsHash: "a".repeat(63) }],
        ["a long hash", { argumentsHash: "a".repeat(65) }],
        ["an uppercase hash", { argumentsHash: "A".repeat(64) }],
        ["a hash that is not hex", { argumentsHash: `${"a".repeat(63)}g` }],
        ["a hash that is not text", { argumentsHash: 1 }],
      ])("rejects %s as invalid_tool_execution", (_label, override) => {
        const fixture = setup();
        const run = createRun(fixture);

        const error = errorOf(() => begin(fixture, run, override));

        expect(error).toMatchObject({ code: "invalid_tool_execution" });
        expect((error as Error).message).not.toContain(HOSTILE);
        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([]);
      });

      it("rejects a missing input", () => {
        const { repos } = setup();

        expectCode(() => repos.toolExecutions.begin(null as never), "invalid_tool_execution");
        expectCode(() => repos.toolExecutions.begin(undefined as never), "invalid_tool_execution");
      });

      it("throws run_not_found for an unknown run", () => {
        const fixture = setup();
        const run = createRun(fixture);

        expectCode(() => begin(fixture, run, { runId: "run_999999" }), "run_not_found");
      });

      it("rejects a repeated idempotency key and leaves the first row alone", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = begin(fixture, run);
        fixture.clock.tick();

        expectCode(
          () => begin(fixture, run, { idempotencyKey: first.idempotencyKey }),
          "duplicate_tool_execution",
        );

        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([first]);
      });

      it("rejects a repeated key even when the first row is finished", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = executionIn(fixture, run, "succeeded");

        expectCode(
          () => begin(fixture, run, { idempotencyKey: first.idempotencyKey }),
          "duplicate_tool_execution",
        );
      });

      it("rejects a repeated id as invalid_tool_execution", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = begin(fixture, run);

        expectCode(() => begin(fixture, run, { id: first.id }), "invalid_tool_execution");

        expect(fixture.repos.toolExecutions.get(first.id)).toEqual(first);
      });

      it("checks in order: invalid input, unknown run, then the duplicate key", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = begin(fixture, run);

        expectCode(
          () =>
            begin(fixture, run, {
              runId: "run_999999",
              idempotencyKey: first.idempotencyKey,
              toolId: null,
            }),
          "invalid_tool_execution",
        );
        expectCode(
          () => begin(fixture, run, { runId: "run_999999", idempotencyKey: first.idempotencyKey }),
          "run_not_found",
        );
        expectCode(
          () => begin(fixture, run, { idempotencyKey: first.idempotencyKey }),
          "duplicate_tool_execution",
        );
      });

      it("returns a copy, so a caller cannot change the stored row", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const stored = begin(fixture, run);

        (stored as { status: ToolExecutionStatus }).status = "succeeded";

        expect(fixture.repos.toolExecutions.get(stored.id)?.status).toBe("running");
      });
    });

    describe("recordTerminal", () => {
      it.each(TOOL_REJECTION_REASONS.filter((reason) => reason !== "unknown_tool"))(
        "stores a call rejected as %s, already complete",
        (reason) => {
          const fixture = setup();
          const run = createRun(fixture);

          const stored = record(fixture, run, { status: "rejected", reason });

          const now = fixture.clock.now().toISOString();
          expect(stored).toMatchObject({
            status: "rejected",
            rejectionReason: reason,
            failureCode: null,
            toolId: TOOL_ID,
            argumentsHash: HASH,
            resultChars: null,
            truncated: false,
            startedAt: now,
            completedAt: now,
          });
          expect(fixture.repos.toolExecutions.get(stored.id)).toEqual(stored);
        },
      );

      it("stores a rejection that never got its arguments validated, without a hash", () => {
        const fixture = setup();
        const run = createRun(fixture);

        const stored = record(
          fixture,
          run,
          { status: "rejected", reason: "invalid_arguments" },
          { argumentsHash: null },
        );

        expect(stored).toMatchObject({ toolId: TOOL_ID, argumentsHash: null });
      });

      it("stores an unknown tool with no tool ID and no hash", () => {
        const fixture = setup();
        const run = createRun(fixture);

        const stored = record(
          fixture,
          run,
          { status: "rejected", reason: "unknown_tool" },
          { toolId: null, argumentsHash: null },
        );

        expect(stored).toMatchObject({
          toolId: null,
          argumentsHash: null,
          rejectionReason: "unknown_tool",
        });
        expect(fixture.repos.toolExecutions.get(stored.id)).toEqual(stored);
      });

      it("stores a call cancelled before it started, with its tool and hash", () => {
        const fixture = setup();
        const run = createRun(fixture);

        const stored = record(fixture, run, { status: "cancelled" });

        const now = fixture.clock.now().toISOString();
        expect(stored).toMatchObject({
          status: "cancelled",
          rejectionReason: null,
          failureCode: null,
          toolId: TOOL_ID,
          argumentsHash: HASH,
          startedAt: now,
          completedAt: now,
        });
      });

      it.each([
        ["a rejection without a reason", { status: "rejected" }, {}],
        ["an unknown reason", { status: "rejected", reason: HOSTILE }, {}],
        ["a reason on a cancelled call", { status: "cancelled", reason: "disabled" }, {}],
        ["a status that was not terminal on arrival", { status: "running" }, {}],
        ["a succeeded call", { status: "succeeded", resultChars: 1, truncated: false }, {}],
        ["a timed out call", { status: "timed_out" }, {}],
        ["an outcome that is not an object", "rejected", {}],
        ["no outcome", undefined, {}],
        [
          "no tool for a reason other than unknown_tool",
          { status: "rejected", reason: "disabled" },
          { toolId: null, argumentsHash: null },
        ],
        [
          "a hash on an unknown tool",
          { status: "rejected", reason: "unknown_tool" },
          { toolId: null },
        ],
        ["a cancelled call without a hash", { status: "cancelled" }, { argumentsHash: null }],
        ["a cancelled call without a tool", { status: "cancelled" }, { toolId: null }],
        [
          "a bad hash",
          { status: "rejected", reason: "disabled" },
          { argumentsHash: "A".repeat(64) },
        ],
        ["a bad tool", { status: "rejected", reason: "disabled" }, { toolId: "UPPER" }],
        ["a bad id", { status: "cancelled" }, { id: "msg_000001" }],
        ["a bad key", { status: "cancelled" }, { idempotencyKey: "" }],
      ])("rejects %s as invalid_tool_execution", (_label, outcome, override) => {
        const fixture = setup();
        const run = createRun(fixture);

        const error = errorOf(() =>
          fixture.repos.toolExecutions.recordTerminal({
            ...newTerminal(run, {}),
            ...override,
            outcome,
          } as never),
        );

        expect(error).toMatchObject({ code: "invalid_tool_execution" });
        expect((error as Error).message).not.toContain(HOSTILE);
        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([]);
      });

      it("throws run_not_found for an unknown run", () => {
        const fixture = setup();
        const run = createRun(fixture);

        expectCode(
          () => record(fixture, run, { status: "cancelled" }, { runId: "run_999999" }),
          "run_not_found",
        );
      });

      it("rejects a repeated idempotency key", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = begin(fixture, run);

        expectCode(
          () =>
            record(
              fixture,
              run,
              { status: "rejected", reason: "duplicate_call" },
              { idempotencyKey: first.idempotencyKey },
            ),
          "duplicate_tool_execution",
        );

        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([first]);
      });
    });

    describe("complete", () => {
      it.each([false, true])("marks a running call succeeded (truncated %s)", (truncated) => {
        const fixture = setup();
        const run = createRun(fixture);
        const started = begin(fixture, run);
        fixture.clock.tick();

        const done = updatedExecution(
          fixture.repos.toolExecutions.complete(started.id, {
            status: "succeeded",
            resultChars: 42,
            truncated,
          }),
        );

        expect(done).toEqual({
          ...started,
          status: "succeeded",
          resultChars: 42,
          truncated,
          completedAt: fixture.clock.now().toISOString(),
        });
        expect(done.startedAt).toBe(started.startedAt);
        expect(fixture.repos.toolExecutions.get(started.id)).toEqual(done);
      });

      describe("policy outcome", () => {
        it("stores the allow decision on a started call and returns it from get", () => {
          const fixture = setup();
          const run = createRun(fixture);
          const policy = { decision: "allow", reason: "low_risk_allowed" } as const;

          const stored = fixture.repos.toolExecutions.begin({ ...newExecution(run), policy });

          expect(stored.policy).toEqual(policy);
          expect(fixture.repos.toolExecutions.get(stored.id)?.policy).toEqual(policy);
        });

        it("stores a require_approval decision on a rejected call", () => {
          const fixture = setup();
          const run = createRun(fixture);
          const policy = {
            decision: "require_approval",
            reason: "medium_risk_needs_approval",
          } as const;

          const stored = fixture.repos.toolExecutions.recordTerminal({
            id: `exec_${nextNumber()}`,
            runId: run.id,
            idempotencyKey: `${run.id}:1`,
            toolId: TOOL_ID,
            argumentsHash: HASH,
            outcome: { status: "rejected", reason: "policy_denied" },
            policy,
          });

          expect(stored).toMatchObject({ status: "rejected", policy });
        });

        it("keeps the policy when a started call completes", () => {
          const fixture = setup();
          const run = createRun(fixture);
          const policy = { decision: "allow", reason: "override_allowed" } as const;
          const started = fixture.repos.toolExecutions.begin({ ...newExecution(run), policy });

          const done = updatedExecution(
            fixture.repos.toolExecutions.complete(started.id, { status: "timed_out" }),
          );

          expect(done.policy).toEqual(policy);
        });

        it.each([
          [
            "a deny on a call that starts running",
            "begin",
            { decision: "deny", reason: "policy_error" },
          ],
          [
            "a require_approval on a call that starts running",
            "begin",
            { decision: "require_approval", reason: "medium_risk_needs_approval" },
          ],
          ["an unknown reason", "begin", { decision: "allow", reason: "free text" }],
          ["an extra field", "begin", { decision: "allow", reason: "low_risk_allowed", path: "x" }],
          ["a missing reason", "begin", { decision: "allow" }],
        ])("refuses %s", (_name, _method, policy) => {
          const fixture = setup();
          const run = createRun(fixture);

          expectCode(
            () =>
              fixture.repos.toolExecutions.begin({
                ...newExecution(run),
                policy,
              } as unknown as Parameters<typeof fixture.repos.toolExecutions.begin>[0]),
            "invalid_tool_execution",
          );
        });
      });

      it("accepts a result of zero characters", () => {
        const fixture = setup();
        const run = createRun(fixture);

        const done = updatedExecution(
          fixture.repos.toolExecutions.complete(begin(fixture, run).id, {
            status: "succeeded",
            resultChars: 0,
            truncated: false,
          }),
        );

        expect(done.resultChars).toBe(0);
      });

      it.each(TOOL_FAILURE_CODES)("marks a running call failed with %s", (code) => {
        const fixture = setup();
        const run = createRun(fixture);
        const started = begin(fixture, run);
        fixture.clock.tick();

        const done = updatedExecution(
          fixture.repos.toolExecutions.complete(started.id, { status: "failed", code }),
        );

        expect(done).toMatchObject({
          status: "failed",
          failureCode: code,
          resultChars: null,
          truncated: false,
          completedAt: fixture.clock.now().toISOString(),
        });
      });

      it.each(["timed_out", "cancelled"] as const)("marks a running call %s", (status) => {
        const fixture = setup();
        const run = createRun(fixture);
        const started = begin(fixture, run);
        fixture.clock.tick();

        const done = updatedExecution(
          fixture.repos.toolExecutions.complete(started.id, { status }),
        );

        expect(done).toEqual({
          ...started,
          status,
          completedAt: fixture.clock.now().toISOString(),
        });
      });

      it.each(TOOL_EXECUTION_STATUSES.filter((status) => status !== "running"))(
        "returns stale for a call that is already %s, and changes nothing",
        (status) => {
          const fixture = setup();
          const run = createRun(fixture);
          const existing = executionIn(fixture, run, status);
          fixture.clock.tick();

          const result = fixture.repos.toolExecutions.complete(existing.id, {
            status: "succeeded",
            resultChars: 1,
            truncated: false,
          });

          expect(result).toEqual({ outcome: "stale", actualStatus: status });
          expect(fixture.repos.toolExecutions.get(existing.id)).toEqual(existing);
        },
      );

      it("lets only the first of two completions win", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const started = begin(fixture, run);
        const first = updatedExecution(
          fixture.repos.toolExecutions.complete(started.id, { status: "timed_out" }),
        );

        const second = fixture.repos.toolExecutions.complete(started.id, {
          status: "failed",
          code: "tool_threw",
        });

        expect(second).toEqual({ outcome: "stale", actualStatus: "timed_out" });
        expect(fixture.repos.toolExecutions.get(started.id)).toEqual(first);
      });

      it("throws tool_execution_not_found for an unknown id", () => {
        const { repos } = setup();

        expectCode(
          () => repos.toolExecutions.complete("exec_999999", { status: "timed_out" }),
          "tool_execution_not_found",
        );
      });

      it.each([
        ["a negative result size", { status: "succeeded", resultChars: -1, truncated: false }],
        ["a fractional result size", { status: "succeeded", resultChars: 1.5, truncated: false }],
        [
          "a result size of NaN",
          { status: "succeeded", resultChars: Number.NaN, truncated: false },
        ],
        [
          "a result size beyond the safe integers",
          { status: "succeeded", resultChars: 2 ** 60, truncated: false },
        ],
        ["a result size that is text", { status: "succeeded", resultChars: "1", truncated: false }],
        ["no result size", { status: "succeeded", truncated: false }],
        ["no truncated flag", { status: "succeeded", resultChars: 1 }],
        [
          "a truncated flag that is not a boolean",
          { status: "succeeded", resultChars: 1, truncated: 1 },
        ],
        ["a failure without a code", { status: "failed" }],
        ["an unknown failure code", { status: "failed", code: HOSTILE }],
        ["a code on a timed out call", { status: "timed_out", code: "tool_threw" }],
        [
          "a result size on a failed call",
          { status: "failed", code: "tool_threw", resultChars: 1 },
        ],
        ["a call that was rejected", { status: "rejected", reason: "disabled" }],
        ["a call that was interrupted", { status: "interrupted" }],
        ["a status that is still running", { status: "running" }],
        ["an unknown status", { status: HOSTILE }],
        ["null", null],
        ["text", "succeeded"],
      ])("rejects %s as invalid_tool_execution, and the row stays running", (_label, finish) => {
        const fixture = setup();
        const run = createRun(fixture);
        const started = begin(fixture, run);

        const error = errorOf(() =>
          fixture.repos.toolExecutions.complete(started.id, finish as never),
        );

        expect(error).toMatchObject({ code: "invalid_tool_execution" });
        expect((error as Error).message).not.toContain(HOSTILE);
        expect(fixture.repos.toolExecutions.get(started.id)).toEqual(started);
      });

      it("checks the finish before it looks for the row", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.toolExecutions.complete("exec_999999", {
              status: "succeeded",
              resultChars: -1,
              truncated: false,
            }),
          "invalid_tool_execution",
        );
      });
    });

    describe("get and listByRun", () => {
      it("returns null for an unknown execution", () => {
        expect(setup().repos.toolExecutions.get("exec_999999")).toBeNull();
      });

      it("lists nothing for a run without calls and throws run_not_found for an unknown run", () => {
        const fixture = setup();
        const run = createRun(fixture);

        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([]);
        expectCode(() => fixture.repos.toolExecutions.listByRun("run_999999"), "run_not_found");
      });

      it("lists the calls of one run in start order, then by id", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const other = createRun(fixture);
        const first = begin(fixture, run, { id: "exec_000900" });
        const sameInstant = begin(fixture, run, { id: "exec_000100" });
        fixture.clock.tick();
        const later = record(fixture, run, { status: "cancelled" }, { id: "exec_000050" });
        begin(fixture, other);

        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([sameInstant, first, later]);
      });

      it("keeps an update visible in the listing, in the same place", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const first = begin(fixture, run);
        fixture.clock.tick();
        const second = begin(fixture, run);
        fixture.clock.tick();

        const done = updatedExecution(
          fixture.repos.toolExecutions.complete(first.id, { status: "timed_out" }),
        );

        expect(fixture.repos.toolExecutions.listByRun(run.id)).toEqual([done, second]);
      });
    });

    describe("interruptRunning", () => {
      it("returns nothing when no call is running", () => {
        expect(setup().repos.toolExecutions.interruptRunning()).toEqual([]);
      });

      it("interrupts every running call, in id order, and sets completedAt", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const other = createRun(fixture);
        const second = begin(fixture, run, { id: "exec_000200" });
        const first = begin(fixture, other, { id: "exec_000100" });
        fixture.clock.tick();

        const changed = fixture.repos.toolExecutions.interruptRunning();

        expect(changed).toEqual([first.id, second.id]);
        for (const before of [first, second]) {
          expect(fixture.repos.toolExecutions.get(before.id)).toEqual({
            ...before,
            status: "interrupted",
            completedAt: fixture.clock.now().toISOString(),
          });
        }
      });

      it.each(TOOL_EXECUTION_STATUSES.filter((status) => status !== "running"))(
        "leaves a call that is %s untouched",
        (status) => {
          const fixture = setup();
          const run = createRun(fixture);
          const existing = executionIn(fixture, run, status);
          fixture.clock.tick();

          const changed = fixture.repos.toolExecutions.interruptRunning();

          expect(changed).toEqual([]);
          expect(fixture.repos.toolExecutions.get(existing.id)).toEqual(existing);
        },
      );

      it("is idempotent: a second call changes nothing", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const started = begin(fixture, run);
        fixture.repos.toolExecutions.interruptRunning();
        const interrupted = fixture.repos.toolExecutions.get(started.id);
        fixture.clock.tick();

        expect(fixture.repos.toolExecutions.interruptRunning()).toEqual([]);

        expect(fixture.repos.toolExecutions.get(started.id)).toEqual(interrupted);
      });

      it("makes a late completion stale", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const started = begin(fixture, run);
        fixture.repos.toolExecutions.interruptRunning();

        const result = fixture.repos.toolExecutions.complete(started.id, { status: "timed_out" });

        expect(result).toEqual({ outcome: "stale", actualStatus: "interrupted" });
      });
    });

    describe("errors", () => {
      it("never echoes caller-supplied text", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const failures: (() => unknown)[] = [
          () => begin(fixture, run, { id: `exec_${HOSTILE}!` }),
          () => begin(fixture, run, { runId: `run_${HOSTILE}!` }),
          () => begin(fixture, run, { idempotencyKey: `${HOSTILE} x` }),
          () => fixture.repos.toolExecutions.complete(`exec_${HOSTILE}`, { status: "timed_out" }),
          () => fixture.repos.toolExecutions.listByRun(`run_${HOSTILE}`),
          () =>
            fixture.repos.toolExecutions.complete("exec_1", {
              status: "failed",
              code: HOSTILE,
            } as never),
        ];

        for (const failure of failures) {
          const error = errorOf(failure);
          expect(error).toBeInstanceOf(RepositoryError);
          expect((error as Error).message).not.toContain(HOSTILE);
        }
      });
    });

    describe("finish type", () => {
      it("accepts every finish the domain defines", () => {
        const finishes: readonly ToolExecutionFinish[] = [
          { status: "succeeded", resultChars: 1, truncated: false },
          { status: "failed", code: "output_not_json" },
          { status: "timed_out" },
          { status: "cancelled" },
        ];
        const fixture = setup();
        const run = createRun(fixture);

        for (const finish of finishes) {
          const started = begin(fixture, run);
          expect(
            updatedExecution(fixture.repos.toolExecutions.complete(started.id, finish)).status,
          ).toBe(finish.status);
        }
      });

      it("keeps hashes distinct per row", () => {
        const fixture = setup();
        const run = createRun(fixture);

        const first = begin(fixture, run);
        const second = begin(fixture, run, { argumentsHash: OTHER_HASH });

        expect([first.argumentsHash, second.argumentsHash]).toEqual([HASH, OTHER_HASH]);
      });
    });
  });
}
