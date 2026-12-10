import {
  createSqliteChatRepositories,
  migrateDatabase,
  openDatabase,
  type SqliteDatabase,
} from "@anton/database";
import {
  RECONCILED_RUN_STATUSES,
  createInMemoryChatRepositories,
  userMessage,
} from "@anton/domain";
import type { ChatRepositories, ChatRepositoryDeps, IdGenerator, RunStatus } from "@anton/domain";
import { FakeProvider } from "@anton/model-providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_CONTEXT_BUDGET_TOKENS,
  TEST_SYSTEM_PROMPT,
  testRedactor,
} from "./chat-defaults.test-support.js";
import { createInMemoryEventBus } from "../events/in-memory-event-bus.js";
import { ManualClock } from "../events/event-bus.test-support.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { describeTransitions, textScript } from "./chat-test-harness.js";
import { reconcileInterruptedRuns } from "./reconcile-interrupted-runs.js";
import { createChatService } from "./send-message.js";

const SECRET_TEXT = "SECRET-draft-text-must-not-be-logged";
const ARGUMENTS_HASH = "a".repeat(64);

/** The legal path from `received` to each transient status. */
type TransientStatus = (typeof RECONCILED_RUN_STATUSES)[number] | "awaiting_approval";

const PATH_TO: Record<TransientStatus, readonly RunStatus[]> = {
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
};

const COMPLETED_PATH: readonly RunStatus[] = ["context_building", "model_running", "completed"];

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

/** Run ids allow letters and digits after the prefix, so the status loses its underscores. */
function runIdFor(status: TransientStatus): string {
  return `run_${status.replaceAll("_", "")}`;
}

function createSqliteRepositories(deps: ChatRepositoryDeps): ChatRepositories {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  return createSqliteChatRepositories(db, deps);
}

function createLoggerWithLines() {
  const lines: string[] = [];
  const logger = createLogger({ level: "info" }, { write: (line) => lines.push(line) });
  return { logger, lines };
}

describe.each([
  ["sqlite", createSqliteRepositories],
  ["in-memory", createInMemoryChatRepositories],
])("reconcileInterruptedRuns (%s)", (_name, makeRepositories) => {
  function setup() {
    const clock = new ManualClock();
    const ids = createIdGenerator();
    const repositories = makeRepositories({ clock, ids });
    return { repositories, clock, ids };
  }

  /** Seeds one run in its own conversation and walks it to `target` along legal transitions. */
  function seedRunAt(repositories: ChatRepositories, runId: string, target: RunStatus): string {
    const conversationId = repositories.conversations.create({}).id;
    repositories.runs.create({ id: runId, conversationId, providerId: "fake", modelId: null });
    const path = target === "completed" ? COMPLETED_PATH : PATH_TO[target as TransientStatus];
    let current: RunStatus = "received";
    for (const next of path) {
      repositories.runs.transition(runId, {
        expected: current,
        next,
        reason: "request_sent",
        ...(next === "completed" ? { finishReason: "stop" as const } : {}),
      });
      current = next;
    }
    return conversationId;
  }

  // `awaiting_approval` is not in the set: it waits for a person and survives a restart (ADR-0039).
  it("moves every executing run to interrupted with the restart reason and keeps its history", () => {
    const { repositories } = setup();
    for (const status of RECONCILED_RUN_STATUSES) {
      seedRunAt(repositories, runIdFor(status), status);
    }
    const { logger } = createLoggerWithLines();

    const result = reconcileInterruptedRuns(repositories, logger);

    expect(result.interruptedRuns).toBe(RECONCILED_RUN_STATUSES.length);
    for (const status of RECONCILED_RUN_STATUSES) {
      const run = repositories.runs.get(runIdFor(status));
      expect(run?.status).toBe("interrupted");
      expect(run?.completedAt).not.toBeNull();
      const history = describeTransitions(repositories, runIdFor(status));
      expect(history[0]).toBe("- -> received (accepted)");
      expect(history.at(-1)).toBe(`${status} -> interrupted (server_restart)`);
      expect(history).toHaveLength(PATH_TO[status].length + 2);
    }
  });

  it("leaves a completed run untouched", () => {
    const { repositories } = setup();
    seedRunAt(repositories, "run_done", "completed");
    const before = repositories.runs.get("run_done");

    const result = reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);

    expect(result.interruptedRuns).toBe(0);
    expect(repositories.runs.get("run_done")).toEqual(before);
    expect(describeTransitions(repositories, "run_done")).toHaveLength(4);
  });

  it("fails a streaming placeholder that no run covers", () => {
    const { repositories } = setup();
    const conversationId = repositories.conversations.create({}).id;
    repositories.messages.append({
      conversationId,
      message: userMessage(SECRET_TEXT),
      status: "streaming",
    });

    const result = reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);

    expect(result.failedMessages).toBe(1);
    expect(repositories.messages.list(conversationId, { limit: 10 }).items[0]?.status).toBe(
      "failed",
    );
  });

  it("is idempotent: the second pass changes nothing", () => {
    const { repositories } = setup();
    seedRunAt(repositories, "run_a", "model_running");
    reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);
    const historyAfterFirst = describeTransitions(repositories, "run_a");

    const second = reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);

    expect(second).toEqual({
      interruptedToolExecutions: 0,
      interruptedRuns: 0,
      failedMessages: 0,
    });
    expect(describeTransitions(repositories, "run_a")).toEqual(historyAfterFirst);
  });

  it("logs counts only, never message content", () => {
    const { repositories } = setup();
    const conversationId = seedRunAt(repositories, "run_a", "model_running");
    repositories.messages.append({
      conversationId,
      message: userMessage(SECRET_TEXT),
      status: "streaming",
    });
    const { logger, lines } = createLoggerWithLines();

    reconcileInterruptedRuns(repositories, logger);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      interruptedToolExecutions: 0,
      interruptedRuns: 1,
      failedMessages: 1,
    });
    expect(lines.join("")).not.toContain(SECRET_TEXT);
  });

  /** Records the intent of one tool call, so the row is `running` like after a crash. */
  function beginToolCall(repositories: ChatRepositories, ids: IdGenerator, runId: string) {
    return repositories.toolExecutions.begin({
      id: ids.next("exec"),
      runId,
      idempotencyKey: `${runId}:1`,
      toolId: "clock.now",
      argumentsHash: ARGUMENTS_HASH,
    });
  }

  it("moves a running tool call to interrupted and counts it, before the runs are closed", () => {
    const { repositories, ids } = setup();
    seedRunAt(repositories, "run_a", "tool_running");
    const running = beginToolCall(repositories, ids, "run_a");
    const { logger, lines } = createLoggerWithLines();

    const result = reconcileInterruptedRuns(repositories, logger);

    expect(result).toMatchObject({ interruptedToolExecutions: 1, interruptedRuns: 1 });
    const stored = repositories.toolExecutions.get(running.id);
    expect(stored?.status).toBe("interrupted");
    expect(stored?.completedAt).not.toBeNull();
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ interruptedToolExecutions: 1 });
  });

  it("leaves finished tool calls as they were", () => {
    const { repositories, ids } = setup();
    seedRunAt(repositories, "run_a", "tool_running");
    const done = beginToolCall(repositories, ids, "run_a");
    repositories.toolExecutions.complete(done.id, {
      status: "succeeded",
      resultChars: 12,
      truncated: false,
    });
    const before = repositories.toolExecutions.get(done.id);

    const result = reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);

    expect(result.interruptedToolExecutions).toBe(0);
    expect(repositories.toolExecutions.get(done.id)).toEqual(before);
  });

  it("interrupts tool calls on its own, and the second pass changes nothing", () => {
    const { repositories, ids } = setup();
    seedRunAt(repositories, "run_a", "tool_running");
    const running = beginToolCall(repositories, ids, "run_a");
    reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);
    const afterFirst = repositories.toolExecutions.get(running.id);

    const second = reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);

    expect(second.interruptedToolExecutions).toBe(0);
    expect(repositories.toolExecutions.get(running.id)).toEqual(afterFirst);
  });

  it("never executes a tool: it only writes state", () => {
    const { repositories, ids } = setup();
    seedRunAt(repositories, "run_a", "tool_running");
    beginToolCall(repositories, ids, "run_a");
    const complete = vi.spyOn(repositories.toolExecutions, "complete");
    const begin = vi.spyOn(repositories.toolExecutions, "begin");

    reconcileInterruptedRuns(repositories, createLoggerWithLines().logger);

    expect(complete).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  it("never calls the provider, and the conversation accepts a new message afterwards", async () => {
    const { repositories, clock, ids } = setup();
    const conversationId = seedRunAt(repositories, "run_crashed", "model_running");
    const provider = new FakeProvider();
    provider.enqueue(textScript("fresh"));
    const { logger } = createLoggerWithLines();

    reconcileInterruptedRuns(repositories, logger);
    expect(provider.requests).toHaveLength(0);

    const service = createChatService({
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      provider,
      repositories,
      bus: createInMemoryEventBus({ clock, onListenerError: () => undefined }),
      clock,
      ids,
      logger,
    });
    const { runId } = service.sendMessage({ conversationId, text: "again" });
    await service.whenIdle();

    expect(provider.requests).toHaveLength(1);
    expect(repositories.runs.get(runId)?.status).toBe("completed");
    expect(repositories.runs.get("run_crashed")?.status).toBe("interrupted");
  });
});
