import {
  RepositoryError,
  RUN_ERROR_CODE_VALUES,
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  RECONCILED_RUN_STATUSES,
  TRANSIENT_RUN_STATUSES,
  assistantMessage,
  userMessage,
  type ChatRepositories,
  type ChatRepositoryDeps,
  type Run,
  type RunChange,
  type RunStatus,
  type RepositoryErrorCode,
  type RunTransitionResult,
} from "@anton/domain";
import { describe, expect, it } from "vitest";
import { createTestClock, createTestIds, type TestClock } from "./chat-repository-contract.js";

const HOSTILE = "SECRET-run-contract-marker";
const PROVIDER_ID = "fake";
const MODEL_ID = "model-1";
const USAGE = { inputTokens: 12, outputTokens: 34, costUsd: 0.5 } as const;
const INTERNAL_ERROR = { code: "internal", message: "x", retryable: false } as const;

/** The shortest legal path from `received` to each status. */
const PATH_TO: Record<RunStatus, readonly RunStatus[]> = {
  received: [],
  context_building: ["context_building"],
  model_running: ["context_building", "model_running"],
  tool_policy_check: ["context_building", "model_running", "tool_policy_check"],
  awaiting_approval: [
    "context_building",
    "model_running",
    "tool_policy_check",
    "awaiting_approval",
  ],
  tool_running: ["context_building", "model_running", "tool_policy_check", "tool_running"],
  continuing_model: [
    "context_building",
    "model_running",
    "tool_policy_check",
    "tool_running",
    "continuing_model",
  ],
  completed: ["context_building", "model_running", "completed"],
  failed: ["failed"],
  cancelled: ["cancelled"],
  interrupted: ["interrupted"],
};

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

function updatedRun(result: RunTransitionResult): Run {
  expect(result.outcome).toBe("updated");
  if (result.outcome !== "updated") {
    throw new Error("unreachable: asserted above");
  }
  return result.run;
}

/**
 * Runs the behavioral contract of the run repository. Every implementation
 * (SQLite, in-memory fake) must pass the same cases.
 */
export function runRunRepositoryContract(
  name: string,
  makeRepositories: (deps: ChatRepositoryDeps) => ChatRepositories,
): void {
  function setup(): Fixture {
    const clock = createTestClock();
    return { repos: makeRepositories({ clock, ids: createTestIds() }), clock };
  }

  let runCounter = 0;
  function nextRunId(): string {
    runCounter += 1;
    return `run_${String(runCounter).padStart(6, "0")}`;
  }

  function createRun(fixture: Fixture, conversationId?: string): Run {
    const owner = conversationId ?? fixture.repos.conversations.create({}).id;
    return fixture.repos.runs.create({
      id: nextRunId(),
      conversationId: owner,
      providerId: PROVIDER_ID,
      modelId: MODEL_ID,
    });
  }

  function advance(fixture: Fixture, run: Run, path: readonly RunStatus[]): Run {
    let current = run;
    for (const next of path) {
      fixture.clock.tick();
      current = updatedRun(
        fixture.repos.runs.transition(run.id, {
          expected: current.status,
          next,
          reason: "request_sent",
          ...(next === "failed"
            ? { error: { code: "internal", message: "x", retryable: false } }
            : {}),
        }),
      );
    }
    return current;
  }

  function runIn(fixture: Fixture, status: RunStatus, conversationId?: string): Run {
    return advance(fixture, createRun(fixture, conversationId), PATH_TO[status]);
  }

  function appendMessage(fixture: Fixture, conversationId: string): string {
    return fixture.repos.messages.append({
      conversationId,
      message: userMessage("hello"),
      status: "complete",
    }).id;
  }

  function appendAssistantMessage(fixture: Fixture, conversationId: string): string {
    return fixture.repos.messages.append({
      conversationId,
      message: assistantMessage("hi"),
      status: "complete",
    }).id;
  }

  describe(`run repository contract: ${name}`, () => {
    describe("create", () => {
      it("stores a run in received with its first history row", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});

        const run = fixture.repos.runs.create({
          id: "run_000001",
          conversationId: conversation.id,
          providerId: PROVIDER_ID,
          modelId: null,
        });

        const now = fixture.clock.now().toISOString();
        expect(run).toEqual({
          id: "run_000001",
          conversationId: conversation.id,
          status: "received",
          providerId: PROVIDER_ID,
          modelId: null,
          userMessageId: null,
          assistantMessageId: null,
          startedAt: now,
          updatedAt: now,
          completedAt: null,
          errorCode: null,
          errorRetryable: null,
          finishReason: null,
          usage: null,
        });
        expect(fixture.repos.runs.get(run.id)).toEqual(run);
        expect(fixture.repos.runs.listTransitions(run.id)).toEqual([
          { runId: run.id, sequence: 1, from: null, to: "received", at: now, reason: "accepted" },
        ]);
      });

      it("rejects an unknown conversation", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.runs.create({
              id: "run_000001",
              conversationId: "conv_999999",
              providerId: PROVIDER_ID,
              modelId: null,
            }),
          "conversation_not_found",
        );
        expect(repos.runs.get("run_000001")).toBeNull();
      });

      it.each([
        ["an id without the run prefix", { id: "msg_000001" }],
        ["an id with hostile characters", { id: `run_${HOSTILE}\n` }],
        ["an empty provider", { providerId: "" }],
        ["a provider that is not text", { providerId: 5 }],
        ["a model that is neither text nor null", { modelId: 5 }],
        ["an undefined model", { modelId: undefined }],
      ])("rejects %s as invalid_run", (_label, override) => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});
        const input = {
          id: "run_000001",
          conversationId: conversation.id,
          providerId: PROVIDER_ID,
          modelId: null,
          ...override,
        };

        const error = errorOf(() => repos.runs.create(input as never));

        expect(error).toMatchObject({ code: "invalid_run" });
        expect((error as Error).message).not.toContain(HOSTILE);
        expect(repos.runs.findActiveByConversation(conversation.id)).toBeNull();
      });

      it("rejects a duplicate run id without touching the first run", () => {
        const fixture = setup();
        const first = createRun(fixture);
        const other = fixture.repos.conversations.create({});

        expectCode(
          () =>
            fixture.repos.runs.create({
              id: first.id,
              conversationId: other.id,
              providerId: PROVIDER_ID,
              modelId: null,
            }),
          "invalid_run",
        );
        expect(fixture.repos.runs.get(first.id)).toEqual(first);
      });

      it("allows one active run per conversation and frees the slot when it finishes", () => {
        const fixture = setup();
        const first = createRun(fixture);

        expectCode(() => createRun(fixture, first.conversationId), "run_already_active");

        advance(fixture, first, ["cancelled"]);
        const second = createRun(fixture, first.conversationId);
        expect(fixture.repos.runs.findActiveByConversation(first.conversationId)).toEqual(second);
      });

      it("lets different conversations run at the same time", () => {
        const fixture = setup();

        const first = createRun(fixture);
        const second = createRun(fixture);

        expect(first.conversationId).not.toBe(second.conversationId);
        expect(fixture.repos.runs.findActiveByConversation(second.conversationId)).toEqual(second);
      });

      it("does not write a history row when the second active run is refused", () => {
        const fixture = setup();
        const first = createRun(fixture);

        expectCode(() => createRun(fixture, first.conversationId), "run_already_active");

        expect(fixture.repos.runs.listTransitions(first.id)).toHaveLength(1);
      });
    });

    describe("sources", () => {
      const HASH = "b".repeat(64);
      const NOTE = {
        sourceType: "note",
        sourceRef: "Home/boiler.md",
        chunkId: "chk_abc",
        contentHash: HASH,
      } as const;
      const MEMORY = {
        sourceType: "memory",
        sourceRef: "mem_0001",
        chunkId: null,
        contentHash: null,
      } as const;

      it("records sources in order and lists them back", () => {
        const fixture = setup();
        const run = createRun(fixture);

        fixture.repos.runs.recordSources(run.id, [NOTE, MEMORY]);

        expect(fixture.repos.runs.listSources(run.id)).toEqual([
          { runId: run.id, ordinal: 1, ...NOTE },
          { runId: run.id, ordinal: 2, ...MEMORY },
        ]);
      });

      it("lists nothing for a run without sources and refuses an unknown run", () => {
        const fixture = setup();
        const run = createRun(fixture);

        expect(fixture.repos.runs.listSources(run.id)).toEqual([]);
        expectCode(() => {
          fixture.repos.runs.listSources("run_999999");
        }, "run_not_found");
        expectCode(() => {
          fixture.repos.runs.recordSources("run_999999", [NOTE]);
        }, "run_not_found");
      });

      it("records at most once per run", () => {
        const fixture = setup();
        const run = createRun(fixture);
        fixture.repos.runs.recordSources(run.id, [NOTE]);

        expectCode(() => {
          fixture.repos.runs.recordSources(run.id, [MEMORY]);
        }, "invalid_run");
        expect(fixture.repos.runs.listSources(run.id)).toHaveLength(1);
      });

      it.each([
        ["a note without a chunk", { ...NOTE, chunkId: null }],
        ["a note without a hash", { ...NOTE, contentHash: null }],
        ["a note with a short hash", { ...NOTE, contentHash: "abc" }],
        ["a memory with a chunk", { ...MEMORY, chunkId: "chk_abc" }],
        ["a memory with a hash", { ...MEMORY, contentHash: HASH }],
        ["an empty reference", { ...NOTE, sourceRef: "" }],
        ["an unknown type", { ...NOTE, sourceType: "web" }],
      ])("refuses %s and stores nothing", (_name, bad) => {
        const fixture = setup();
        const run = createRun(fixture);

        expectCode(() => {
          fixture.repos.runs.recordSources(run.id, [NOTE, bad as never]);
        }, "invalid_run");
        expect(fixture.repos.runs.listSources(run.id)).toEqual([]);
      });

      it("accepts an empty list and refuses more than 50 entries", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const many = Array.from({ length: 51 }, () => NOTE);

        expectCode(() => {
          fixture.repos.runs.recordSources(run.id, many);
        }, "invalid_run");
        fixture.repos.runs.recordSources(run.id, []);
        expect(fixture.repos.runs.listSources(run.id)).toEqual([]);
      });
    });

    describe("get and find", () => {
      it("returns null for an unknown run", () => {
        expect(setup().repos.runs.get("run_999999")).toBeNull();
      });

      it("returns null when the conversation has no active run", () => {
        const fixture = setup();
        const finished = runIn(fixture, "completed");

        expect(fixture.repos.runs.findActiveByConversation(finished.conversationId)).toBeNull();
        expect(fixture.repos.runs.findActiveByConversation("conv_999999")).toBeNull();
      });

      it.each(TRANSIENT_RUN_STATUSES)("finds a run that is %s", (status) => {
        const fixture = setup();
        const run = runIn(fixture, status);

        expect(fixture.repos.runs.findActiveByConversation(run.conversationId)?.id).toBe(run.id);
      });

      it.each(TERMINAL_RUN_STATUSES)("does not find a run that is %s", (status) => {
        const fixture = setup();
        const run = runIn(fixture, status);

        expect(fixture.repos.runs.findActiveByConversation(run.conversationId)).toBeNull();
      });

      it("returns copies, so a caller cannot change the stored run", () => {
        const fixture = setup();
        const run = createRun(fixture);

        (run as { status: RunStatus }).status = "completed";

        expect(fixture.repos.runs.get(run.id)?.status).toBe("received");
      });
    });

    describe("transition", () => {
      it("applies a legal move, moves updatedAt and appends a sequenced history row", () => {
        const fixture = setup();
        const run = createRun(fixture);
        fixture.clock.tick();

        const updated = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "received",
            next: "context_building",
            reason: "input_stored",
          }),
        );

        const now = fixture.clock.now().toISOString();
        expect(updated).toEqual({ ...run, status: "context_building", updatedAt: now });
        expect(updated.startedAt).toBe(run.startedAt);
        expect(updated.completedAt).toBeNull();
        expect(fixture.repos.runs.get(run.id)).toEqual(updated);
        expect(fixture.repos.runs.listTransitions(run.id)).toEqual([
          expect.objectContaining({ sequence: 1, from: null, to: "received" }),
          {
            runId: run.id,
            sequence: 2,
            from: "received",
            to: "context_building",
            at: now,
            reason: "input_stored",
          },
        ]);
      });

      it("numbers history rows 1..n in order across a long path", () => {
        const fixture = setup();
        const run = createRun(fixture);

        advance(fixture, run, PATH_TO.continuing_model);

        const history = fixture.repos.runs.listTransitions(run.id);
        expect(history.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(history.map(({ to }) => to)).toEqual(["received", ...PATH_TO.continuing_model]);
        expect(history.map(({ from }) => from)).toEqual([
          null,
          "received",
          ...PATH_TO.continuing_model.slice(0, -1),
        ]);
      });

      it.each(TERMINAL_RUN_STATUSES)("sets completedAt when the run becomes %s", (status) => {
        const fixture = setup();
        const run = runIn(fixture, status);

        expect(run.completedAt).toBe(run.updatedAt);
        expect(run.completedAt).toBe(fixture.clock.now().toISOString());
      });

      it("keeps completedAt empty for every transient status", () => {
        const fixture = setup();

        for (const status of TRANSIENT_RUN_STATUSES) {
          expect(runIn(fixture, status).completedAt).toBeNull();
        }
      });

      it("stores the error of a failed run", () => {
        const fixture = setup();
        const run = runIn(fixture, "model_running");

        const failed = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "model_running",
            next: "failed",
            reason: "provider_error",
            error: { code: "rate-limit", message: "ignored text", retryable: true },
          }),
        );

        expect(failed).toMatchObject({
          status: "failed",
          errorCode: "rate-limit",
          errorRetryable: true,
          finishReason: null,
          usage: null,
        });
        expect(JSON.stringify(failed)).not.toContain("ignored text");
        expect(fixture.repos.runs.get(run.id)).toEqual(failed);
      });

      it("stores finish reason and usage of a completed run", () => {
        const fixture = setup();
        const run = runIn(fixture, "model_running");

        const completed = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "model_running",
            next: "completed",
            reason: "answer_complete",
            finishReason: "length",
            usage: USAGE,
          }),
        );

        expect(completed).toMatchObject({
          status: "completed",
          finishReason: "length",
          usage: USAGE,
        });
        expect(fixture.repos.runs.get(run.id)).toEqual(completed);
      });

      it("stores usage without a cost, and a completed run without usage", () => {
        const fixture = setup();
        const withTokens = runIn(fixture, "model_running");
        const without = runIn(fixture, "model_running");

        const first = updatedRun(
          fixture.repos.runs.transition(withTokens.id, {
            expected: "model_running",
            next: "completed",
            reason: "answer_complete",
            usage: { inputTokens: 1, outputTokens: 0 },
          }),
        );
        const second = updatedRun(
          fixture.repos.runs.transition(without.id, {
            expected: "model_running",
            next: "completed",
            reason: "answer_complete",
          }),
        );

        expect(first.usage).toEqual({ inputTokens: 1, outputTokens: 0 });
        expect(first.finishReason).toBeNull();
        expect(second.usage).toBeNull();
      });

      it.each(["failed", "cancelled", "interrupted"] as const)(
        "stores the usage a %s run spent",
        (next) => {
          const fixture = setup();
          const run = runIn(fixture, "model_running");

          const finished = updatedRun(
            fixture.repos.runs.transition(run.id, {
              expected: "model_running",
              next,
              reason: "internal_error",
              usage: USAGE,
              ...(next === "failed" ? { error: INTERNAL_ERROR } : {}),
            }),
          );

          expect(finished).toMatchObject({ status: next, usage: USAGE, finishReason: null });
          expect(fixture.repos.runs.get(run.id)).toEqual(finished);
        },
      );

      it.each(RUN_ERROR_CODE_VALUES)("stores the error code %s of a failed run", (code) => {
        const fixture = setup();
        const run = runIn(fixture, "model_running");

        const failed = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "model_running",
            next: "failed",
            reason: "provider_error",
            error: { code, message: "x", retryable: true },
          }),
        );

        expect(failed).toMatchObject({ errorCode: code, errorRetryable: true });
        expect(fixture.repos.runs.get(run.id)).toEqual(failed);
      });

      it.each(TERMINAL_RUN_STATUSES)("reads back a run that ended %s", (status) => {
        const fixture = setup();

        const run = runIn(fixture, status);

        expect(run.status).toBe(status);
        expect(fixture.repos.runs.get(run.id)).toEqual(run);
      });

      it("returns stale, and writes nothing, when the stored status is not the expected one", () => {
        const fixture = setup();
        const run = runIn(fixture, "model_running");
        const historyBefore = fixture.repos.runs.listTransitions(run.id);
        fixture.clock.tick();

        const result = fixture.repos.runs.transition(run.id, {
          expected: "context_building",
          next: "model_running",
          reason: "request_sent",
          assistantMessageId: appendAssistantMessage(fixture, run.conversationId),
        });

        expect(result).toEqual({ outcome: "stale", actualStatus: "model_running" });
        expect(fixture.repos.runs.get(run.id)).toEqual(run);
        expect(fixture.repos.runs.listTransitions(run.id)).toEqual(historyBefore);
      });

      it("returns stale for a lost race against a terminal status", () => {
        const fixture = setup();
        const run = runIn(fixture, "cancelled");

        const result = fixture.repos.runs.transition(run.id, {
          expected: "model_running",
          next: "completed",
          reason: "answer_complete",
        });

        expect(result).toEqual({ outcome: "stale", actualStatus: "cancelled" });
      });

      it("throws illegal_run_transition for a move the table forbids, even when the status is stale", () => {
        const fixture = setup();
        const run = runIn(fixture, "model_running");

        const error = errorOf(() =>
          fixture.repos.runs.transition(run.id, {
            expected: "completed",
            next: "received",
            reason: "accepted",
          }),
        );

        expect(error).toMatchObject({
          code: "illegal_run_transition",
          from: "completed",
          to: "received",
        });
        expect(fixture.repos.runs.get(run.id)).toEqual(run);
        expect(fixture.repos.runs.listTransitions(run.id)).toHaveLength(
          PATH_TO.model_running.length + 1,
        );
      });

      it("refuses a self transition", () => {
        const fixture = setup();
        const run = createRun(fixture);

        expectCode(
          () =>
            fixture.repos.runs.transition(run.id, {
              expected: "received",
              next: "received",
              reason: "accepted",
            }),
          "illegal_run_transition",
        );
      });

      it("never moves a terminal run", () => {
        const fixture = setup();

        for (const status of TERMINAL_RUN_STATUSES) {
          const run = runIn(fixture, status);
          for (const next of RUN_STATUSES) {
            expectCode(
              () =>
                fixture.repos.runs.transition(run.id, {
                  expected: status,
                  next,
                  reason: "internal_error",
                  ...(next === "failed" ? { error: INTERNAL_ERROR } : {}),
                }),
              "illegal_run_transition",
            );
          }
          expect(fixture.repos.runs.get(run.id)).toEqual(run);
        }
      });

      it("checks the run exists before the move is legal", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.runs.transition("run_999999", {
              expected: "completed",
              next: "received",
              reason: "accepted",
            }),
          "run_not_found",
        );
      });

      it("checks the change is valid before the run exists", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.runs.transition("run_999999", {
              expected: "received",
              next: "context_building",
              reason: "nonsense" as never,
            }),
          "invalid_run",
        );
      });

      it.each([
        ["an unknown expected status", { expected: "paused" }],
        ["an unknown next status", { next: "paused" }],
        ["an unknown reason", { reason: "because" }],
        ["a reason that is not text", { reason: 5 }],
        [
          "an error on a target that is not failed",
          { error: { code: "internal", message: "m", retryable: false } },
        ],
        ["a finish reason on a target that is not completed", { finishReason: "stop" }],
        ["usage on a transition that is not terminal", { usage: USAGE }],
        ["a failed run without an error", { next: "failed" }],
        ["a message link that is not an id", { userMessageId: `msg_${HOSTILE}\n` }],
        ["an assistant link with the wrong prefix", { assistantMessageId: "conv_000001" }],
      ])("rejects %s as invalid_run", (_label, override) => {
        const fixture = setup();
        const run = createRun(fixture);
        const change = {
          expected: "received",
          next: "context_building",
          reason: "input_stored",
          ...override,
        };

        const error = errorOf(() => fixture.repos.runs.transition(run.id, change as never));

        expect(error).toMatchObject({ code: "invalid_run" });
        expect((error as Error).message).not.toContain(HOSTILE);
        expect(fixture.repos.runs.get(run.id)).toEqual(run);
      });

      it.each([
        ["an unknown error code", { code: "boom", message: "m", retryable: false }],
        ["an error without retryable", { code: "internal", message: "m" }],
        [
          "a retryable flag that is not a boolean",
          { code: "internal", message: "m", retryable: 1 },
        ],
        ["a null error", null],
      ])("rejects a failed run with %s", (_label, error) => {
        const fixture = setup();
        const run = createRun(fixture);

        expectCode(
          () =>
            fixture.repos.runs.transition(run.id, {
              expected: "received",
              next: "failed",
              reason: "internal_error",
              error: error as never,
            }),
          "invalid_run",
        );
        expect(fixture.repos.runs.get(run.id)?.status).toBe("received");
      });

      it.each([
        ["an unknown finish reason", { finishReason: "tool_calls" }],
        ["usage without output tokens", { usage: { inputTokens: 1 } }],
        ["usage without input tokens", { usage: { outputTokens: 1 } }],
        ["a negative token count", { usage: { inputTokens: -1, outputTokens: 1 } }],
        ["a fractional token count", { usage: { inputTokens: 1.5, outputTokens: 1 } }],
        ["a negative cost", { usage: { inputTokens: 1, outputTokens: 1, costUsd: -0.1 } }],
        [
          "a cost that is not finite",
          { usage: { inputTokens: 1, outputTokens: 1, costUsd: Infinity } },
        ],
        ["null usage", { usage: null }],
      ])("rejects a completed run with %s", (_label, override) => {
        const fixture = setup();
        const run = runIn(fixture, "model_running");

        expectCode(
          () =>
            fixture.repos.runs.transition(run.id, {
              expected: "model_running",
              next: "completed",
              reason: "answer_complete",
              ...override,
            } as RunChange),
          "invalid_run",
        );
        expect(fixture.repos.runs.get(run.id)).toEqual(run);
      });

      it("accepts a failure from every transient status", () => {
        const fixture = setup();

        for (const status of TRANSIENT_RUN_STATUSES) {
          const run = runIn(fixture, status);
          const failed = updatedRun(
            fixture.repos.runs.transition(run.id, {
              expected: status,
              next: "failed",
              reason: "internal_error",
              error: { code: "internal", message: "m", retryable: false },
            }),
          );
          expect(failed.status).toBe("failed");
        }
      });
    });

    describe("message links", () => {
      it("links the user and assistant messages and keeps them", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const userId = appendMessage(fixture, run.conversationId);
        const assistantId = appendAssistantMessage(fixture, run.conversationId);

        const linked = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "received",
            next: "context_building",
            reason: "input_stored",
            userMessageId: userId,
          }),
        );
        const both = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "context_building",
            next: "model_running",
            reason: "request_sent",
            assistantMessageId: assistantId,
          }),
        );

        expect(linked.userMessageId).toBe(userId);
        expect(linked.assistantMessageId).toBeNull();
        expect(both).toMatchObject({ userMessageId: userId, assistantMessageId: assistantId });
      });

      it("never replaces a link that is already set", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const firstUser = appendMessage(fixture, run.conversationId);
        const secondUser = appendMessage(fixture, run.conversationId);
        const firstAssistant = appendAssistantMessage(fixture, run.conversationId);
        const secondAssistant = appendAssistantMessage(fixture, run.conversationId);
        fixture.repos.runs.transition(run.id, {
          expected: "received",
          next: "context_building",
          reason: "input_stored",
          userMessageId: firstUser,
          assistantMessageId: firstAssistant,
        });

        const later = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "context_building",
            next: "model_running",
            reason: "request_sent",
            userMessageId: secondUser,
            assistantMessageId: secondAssistant,
          }),
        );

        expect(later).toMatchObject({
          userMessageId: firstUser,
          assistantMessageId: firstAssistant,
        });
      });

      it("keeps links through later transitions that do not mention them", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const userId = appendMessage(fixture, run.conversationId);
        fixture.repos.runs.transition(run.id, {
          expected: "received",
          next: "context_building",
          reason: "input_stored",
          userMessageId: userId,
        });

        const cancelled = updatedRun(
          fixture.repos.runs.transition(run.id, {
            expected: "context_building",
            next: "cancelled",
            reason: "user_cancel",
          }),
        );

        expect(cancelled.userMessageId).toBe(userId);
      });

      it("rejects a message that is unknown or belongs to another conversation, and writes nothing", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const otherConversation = fixture.repos.conversations.create({});
        const foreign = appendMessage(fixture, otherConversation.id);
        const historyBefore = fixture.repos.runs.listTransitions(run.id);

        for (const messageId of [foreign, "msg_999999"]) {
          expectCode(
            () =>
              fixture.repos.runs.transition(run.id, {
                expected: "received",
                next: "context_building",
                reason: "input_stored",
                userMessageId: messageId,
              }),
            "invalid_run",
          );
        }

        expect(fixture.repos.runs.get(run.id)).toEqual(run);
        expect(fixture.repos.runs.listTransitions(run.id)).toEqual(historyBefore);
      });

      it("rejects a link whose message has the wrong role, and writes nothing", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const user = appendMessage(fixture, run.conversationId);
        const assistant = appendAssistantMessage(fixture, run.conversationId);
        const historyBefore = fixture.repos.runs.listTransitions(run.id);

        expectCode(
          () =>
            fixture.repos.runs.transition(run.id, {
              expected: "received",
              next: "context_building",
              reason: "input_stored",
              userMessageId: assistant,
            }),
          "invalid_run",
        );
        expectCode(
          () =>
            fixture.repos.runs.transition(run.id, {
              expected: "received",
              next: "context_building",
              reason: "input_stored",
              assistantMessageId: user,
            }),
          "invalid_run",
        );

        expect(fixture.repos.runs.get(run.id)).toEqual(run);
        expect(fixture.repos.runs.listTransitions(run.id)).toEqual(historyBefore);
      });
    });

    describe("listTransitions", () => {
      it("throws run_not_found for an unknown run", () => {
        expectCode(() => setup().repos.runs.listTransitions("run_999999"), "run_not_found");
      });

      it("keeps the history of different runs apart", () => {
        const fixture = setup();
        const first = createRun(fixture);
        const second = createRun(fixture);
        advance(fixture, first, ["cancelled"]);

        expect(fixture.repos.runs.listTransitions(first.id)).toHaveLength(2);
        expect(fixture.repos.runs.listTransitions(second.id)).toHaveLength(1);
      });

      it("returns copies", () => {
        const fixture = setup();
        const run = createRun(fixture);

        const [first] = fixture.repos.runs.listTransitions(run.id);
        expect(first).toBeDefined();
        (first as { to: RunStatus }).to = "completed";

        expect(fixture.repos.runs.listTransitions(run.id)[0]?.to).toBe("received");
      });
    });

    describe("interruptUnfinished", () => {
      it("interrupts every transient run with one history row each", () => {
        const fixture = setup();
        // `awaiting_approval` waits for a person and survives a restart (ADR-0039).
        const runs = RECONCILED_RUN_STATUSES.map((status) => runIn(fixture, status));
        fixture.clock.tick();

        const interruptedIds = fixture.repos.runs.interruptUnfinished("server_restart");

        expect([...interruptedIds].sort()).toEqual(runs.map(({ id }) => id).sort());
        const now = fixture.clock.now().toISOString();
        for (const run of runs) {
          const after = fixture.repos.runs.get(run.id);
          expect(after).toEqual({
            ...run,
            status: "interrupted",
            updatedAt: now,
            completedAt: now,
          });
          const history = fixture.repos.runs.listTransitions(run.id);
          expect(history.at(-1)).toEqual({
            runId: run.id,
            sequence: history.length,
            from: run.status,
            to: "interrupted",
            at: now,
            reason: "server_restart",
          });
          expect(history.filter(({ to }) => to === "interrupted")).toHaveLength(1);
          expect(fixture.repos.runs.findActiveByConversation(run.conversationId)).toBeNull();
        }
      });

      it("is idempotent", () => {
        const fixture = setup();
        runIn(fixture, "tool_running");
        expect(fixture.repos.runs.interruptUnfinished("server_restart")).toHaveLength(1);
        const snapshot = RUN_STATUSES.length;

        expect(fixture.repos.runs.interruptUnfinished("server_restart")).toEqual([]);
        expect(snapshot).toBe(RUN_STATUSES.length);
      });

      it("leaves terminal runs untouched", () => {
        const fixture = setup();
        const terminals = TERMINAL_RUN_STATUSES.map((status) => runIn(fixture, status));
        const histories = terminals.map(({ id }) => fixture.repos.runs.listTransitions(id));
        fixture.clock.tick();

        expect(fixture.repos.runs.interruptUnfinished("server_restart")).toEqual([]);

        terminals.forEach((run, index) => {
          expect(fixture.repos.runs.get(run.id)).toEqual(run);
          expect(fixture.repos.runs.listTransitions(run.id)).toEqual(histories[index]);
        });
      });

      it("returns nothing for an empty store and lets the conversation start a new run", () => {
        const fixture = setup();
        expect(fixture.repos.runs.interruptUnfinished("server_restart")).toEqual([]);

        const stuck = runIn(fixture, "tool_running");
        fixture.repos.runs.interruptUnfinished("server_restart");

        expect(createRun(fixture, stuck.conversationId).status).toBe("received");
      });

      it("leaves a run that waits for approval untouched, and lists it", () => {
        const fixture = setup();
        const waiting = runIn(fixture, "awaiting_approval");
        const running = runIn(fixture, "tool_running");

        const interrupted = fixture.repos.runs.interruptUnfinished("server_restart");

        expect(interrupted).toEqual([running.id]);
        expect(fixture.repos.runs.get(waiting.id)).toEqual(waiting);
        expect(fixture.repos.runs.listAwaitingApproval().map((run) => run.id)).toEqual([
          waiting.id,
        ]);
        expect(fixture.repos.runs.listTransitions(waiting.id).at(-1)?.to).toBe("awaiting_approval");
      });

      it("keeps links and error fields of the run it interrupts", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const userId = appendMessage(fixture, run.conversationId);
        fixture.repos.runs.transition(run.id, {
          expected: "received",
          next: "context_building",
          reason: "input_stored",
          userMessageId: userId,
        });

        fixture.repos.runs.interruptUnfinished("server_restart");

        expect(fixture.repos.runs.get(run.id)).toMatchObject({
          status: "interrupted",
          userMessageId: userId,
          errorCode: null,
          errorRetryable: null,
        });
      });
    });

    describe("errors", () => {
      it("keeps hostile content out of every error text", () => {
        const fixture = setup();
        const run = createRun(fixture);
        const hostileId = `run_${HOSTILE}\nforged log line`;
        const attempts: readonly (() => unknown)[] = [
          () =>
            fixture.repos.runs.transition(hostileId, {
              expected: "received",
              next: "failed",
              reason: "internal_error",
              error: INTERNAL_ERROR,
            }),
          () => fixture.repos.runs.listTransitions(hostileId),
          () =>
            fixture.repos.runs.create({
              id: hostileId,
              conversationId: run.conversationId,
              providerId: HOSTILE,
              modelId: null,
            }),
          () =>
            fixture.repos.runs.create({
              id: "run_000900",
              conversationId: `conv_${HOSTILE}`,
              providerId: PROVIDER_ID,
              modelId: null,
            }),
        ];

        for (const attempt of attempts) {
          const error = errorOf(attempt);
          expect(error).toBeInstanceOf(RepositoryError);
          const dump = JSON.stringify(error, Object.getOwnPropertyNames(error));
          expect(dump).not.toContain(HOSTILE);
          expect((error as Error).stack).not.toContain(HOSTILE);
          expect((error as Error).cause).toBeUndefined();
        }
      });
    });
  });
}
