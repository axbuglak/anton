import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RUN_RESULT_BUDGET_CHARS,
  ToolPipelineError,
  createToolExecutor,
} from "@anton/agent-runtime";
import { createTestPolicy } from "../policy/test-policy.test-support.js";
import type {
  ResultBudget,
  Scheduler,
  ToolCallScope,
  ToolExecutionResult,
  ToolExecutor,
} from "@anton/agent-runtime";
import { createSqliteChatRepositories, migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { ChatRepositories, JsonValue, Permission, ToolCall } from "@anton/domain";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import type { ToolRegistry } from "@anton/tool-registry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  TEST_CONTEXT_BUDGET_TOKENS,
  TEST_SYSTEM_PROMPT,
  testRedactor,
} from "./chat-defaults.test-support.js";
import { ManualClock } from "../events/event-bus.test-support.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { createChatServices } from "./create-chat-services.js";

// Real assembly: SQLite file with migrations, the real registry and defineTool, the real
// executor and the real runs. Only the clock, the timer and the tools' behavior are scripted.

const TOOL_TIMEOUT_MS = 5_000;
const SECRET_KEY = "sk-test-INTEGRATION-9f8e7d6c5b4a";
const NOTE_BODY = "Private note body: dentist appointment on Friday at 9";
const THROWN_TEXT = `connection failed for ${SECRET_KEY}`;
const SENTINELS = [SECRET_KEY, NOTE_BODY, THROWN_TEXT];

const ECHO = "test.echo";
const THROWING = "test.throwing";
const HANGING = "test.hanging";
const STUBBORN = "test.stubborn";
const MEDIUM = "test.medium";
const NEEDS_PERMISSION = "test.needs_permission";
const SCRIPTED = "test.scripted";
const ALL_TOOL_IDS = [ECHO, THROWING, HANGING, STUBBORN, MEDIUM, NEEDS_PERMISSION, SCRIPTED];

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Timers fire only when the test says so. */
function createManualScheduler() {
  const pending = new Set<() => void>();
  const schedule: Scheduler = (callback) => {
    const entry = (): void => {
      pending.delete(entry);
      callback();
    };
    pending.add(entry);
    return () => {
      pending.delete(entry);
    };
  };
  return {
    schedule,
    fireAll: () => {
      for (const entry of [...pending]) entry();
    },
    pendingCount: () => pending.size,
  };
}

function createBudget(): ResultBudget {
  let remaining = DEFAULT_RUN_RESULT_BUDGET_CHARS;
  return {
    remaining: () => remaining,
    consume: (characters) => {
      remaining = Math.max(0, remaining - characters);
    },
  };
}

interface Harness {
  readonly directory: string;
  readonly databasePath: string;
  readonly db: SqliteDatabase;
  readonly repositories: ChatRepositories;
  readonly registry: ToolRegistry;
  readonly executor: ToolExecutor;
  readonly scheduler: ReturnType<typeof createManualScheduler>;
  readonly logLines: string[];
  readonly runAbort: AbortController;
  readonly runId: string;
  readonly conversationId: string;
  readonly executeCalls: Record<string, number>;
  readonly gates: {
    scripted: Deferred<JsonValue>;
    readonly stubborn: Deferred<JsonValue>;
  };
  scope(callOrdinal: number, overrides?: Partial<ToolCallScope>): ToolCallScope;
  /** A call whose provider id is `call_1` unless the test says otherwise. */
  call(name: string, args?: Record<string, JsonValue>, id?: string): ToolCall;
}

const directories: string[] = [];
const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    try {
      db.close();
    } catch {
      // Already closed by the test that simulates a restart.
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createHarness(options: { executionsOverride?: ChatRepositories["toolExecutions"] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "anton-tool-exec-"));
  directories.push(directory);
  const databasePath = join(directory, "anton.sqlite");
  const db = openDatabase({ path: databasePath });
  openDatabases.push(db);
  migrateDatabase(db);

  const clock = new ManualClock();
  const ids = createIdGenerator();
  const repositories = createSqliteChatRepositories(db, { clock, ids });
  const conversationId = repositories.conversations.create({}).id;
  const runId = ids.next("run");
  repositories.runs.create({ id: runId, conversationId, providerId: "fake", modelId: null });

  const logLines: string[] = [];
  const logger = createLogger({ level: "debug" }, { write: (line) => logLines.push(line) });
  const scheduler = createManualScheduler();
  const executeCalls: Record<string, number> = {};
  const gates = { scripted: deferred<JsonValue>(), stubborn: deferred<JsonValue>() };
  const registry = createToolRegistry();
  for (const tool of buildTools(executeCalls, gates)) registry.register(tool);

  const executor = createToolExecutor({
    catalog: registry,
    executions: options.executionsOverride ?? repositories.toolExecutions,
    policy: createTestPolicy(),
    clock,
    ids,
    logger,
    scheduler: scheduler.schedule,
  });
  const runAbort = new AbortController();
  const budget = createBudget();

  const harness: Harness = {
    directory,
    databasePath,
    db,
    repositories,
    registry,
    executor,
    scheduler,
    logLines,
    runAbort,
    runId,
    conversationId,
    executeCalls,
    gates,
    scope: (callOrdinal, overrides = {}) => ({
      runId,
      conversationId,
      callOrdinal,
      signal: runAbort.signal,
      offeredToolIds: new Set(ALL_TOOL_IDS),
      grantedPermissions: new Set<Permission>(),
      resultBudget: budget,
      ...overrides,
    }),
    call: (name, args = {}, id = "call_1") => ({ id, name, arguments: args }),
  };
  return harness;
}

function buildTools(
  calls: Record<string, number>,
  gates: Harness["gates"],
): ReturnType<typeof defineTool>[] {
  const count = (id: string): void => {
    calls[id] = (calls[id] ?? 0) + 1;
  };
  const common = { timeoutMs: TOOL_TIMEOUT_MS, permissions: [] as Permission[] };
  const textInput = z.strictObject({ text: z.string() });
  const emptyInput = z.strictObject({});
  return [
    defineTool({
      ...common,
      id: ECHO,
      description: "Echoes the text.",
      input: textInput,
      risk: "low",
      execute: (input, context) => {
        count(ECHO);
        // Logs a size, never the text: the privacy test relies on tools logging structured facts.
        context.logger.info({ length: input.text.length }, "echo ran");
        return Promise.resolve({ echoed: input.text, key: SECRET_KEY, note: NOTE_BODY });
      },
    }),
    defineTool({
      ...common,
      id: THROWING,
      description: "Always throws.",
      input: emptyInput,
      risk: "low",
      execute: () => {
        count(THROWING);
        return Promise.reject(new TypeError(THROWN_TEXT));
      },
    }),
    defineTool({
      ...common,
      id: HANGING,
      description: "Waits until aborted, then gives up.",
      input: emptyInput,
      risk: "low",
      execute: (_input, context) => {
        count(HANGING);
        return new Promise<JsonValue>((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => {
              reject(new Error(THROWN_TEXT));
            },
            { once: true },
          );
        });
      },
    }),
    defineTool({
      ...common,
      id: STUBBORN,
      description: "Ignores the abort signal.",
      input: emptyInput,
      risk: "low",
      execute: () => {
        count(STUBBORN);
        return gates.stubborn.promise;
      },
    }),
    defineTool({
      ...common,
      id: MEDIUM,
      description: "A medium-risk tool.",
      input: emptyInput,
      risk: "medium",
      execute: () => {
        count(MEDIUM);
        return Promise.resolve("never");
      },
    }),
    defineTool({
      id: NEEDS_PERMISSION,
      description: "Needs a permission.",
      input: emptyInput,
      risk: "low",
      timeoutMs: TOOL_TIMEOUT_MS,
      permissions: ["memory.read"],
      execute: () => {
        count(NEEDS_PERMISSION);
        return Promise.resolve("never");
      },
    }),
    defineTool({
      ...common,
      id: SCRIPTED,
      description: "Waits for the test to release it.",
      input: emptyInput,
      risk: "low",
      execute: () => {
        count(SCRIPTED);
        return gates.scripted.promise;
      },
    }),
  ];
}

function storedRows(h: Harness): unknown[] {
  return h.db.prepare("SELECT * FROM tool_executions ORDER BY started_at, id").all();
}

function expectNoSentinels(text: string): void {
  for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
  expect(text).not.toContain("connection failed");
}

function onlyExecution(h: Harness) {
  const rows = h.repositories.toolExecutions.listByRun(h.runId);
  expect(rows).toHaveLength(1);
  return rows[0] as NonNullable<(typeof rows)[number]>;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("tool execution: success", () => {
  it("persists a succeeded row with ids, hash and size only, and returns a framed message", async () => {
    const h = createHarness();

    const result = await h.executor.execute(h.call(ECHO, { text: "hello" }), h.scope(1));

    expect(result.outcome.status).toBe("succeeded");
    expect(result.message.toolCallId).toBe("call_1");
    expect(result.message.isError).toBe(false);
    expect(result.message.content).toContain("untrusted");
    expect(result.message.content).toContain("hello");
    const row = onlyExecution(h);
    expect(row).toMatchObject({
      id: result.executionId,
      runId: h.runId,
      toolId: ECHO,
      status: "succeeded",
      rejectionReason: null,
      failureCode: null,
    });
    expect(row.argumentsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.resultChars).toBe(result.message.content.length);
    expect(row.completedAt).not.toBeNull();
    expect(h.executeCalls[ECHO]).toBe(1);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it("gives equal arguments the same hash and different tools different hashes", async () => {
    const h = createHarness();

    await h.executor.execute(h.call(ECHO, { text: "same" }), h.scope(1));
    await h.executor.execute(h.call(ECHO, { text: "same" }, "call_2"), h.scope(2));
    await h.executor.execute(h.call(ECHO, { text: "other" }, "call_3"), h.scope(3));

    // Rows share a timestamp under the manual clock, so the list order is not call order.
    const hashes = h.repositories.toolExecutions
      .listByRun(h.runId)
      .toSorted((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey))
      .map((row) => row.argumentsHash);
    expect(hashes[0]).toBe(hashes[1]);
    expect(hashes[0]).not.toBe(hashes[2]);
  });
});

describe("tool execution: rejections are recorded and never run the tool", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly reason: string;
    readonly toolId: string | null;
    readonly setup?: (h: Harness) => void;
    readonly call: (h: Harness) => ToolCall;
    readonly scope?: (h: Harness) => Partial<ToolCallScope>;
    readonly neverRan?: string;
  }> = [
    {
      name: "a tool the catalog does not have",
      reason: "unknown_tool",
      toolId: null,
      call: (h) => h.call("test.missing"),
    },
    {
      name: "a tool that exists but was not offered this turn",
      reason: "unknown_tool",
      toolId: null,
      call: (h) => h.call(ECHO, { text: "x" }),
      scope: () => ({ offeredToolIds: new Set([THROWING]) }),
      neverRan: ECHO,
    },
    {
      name: "arguments that fail validation",
      reason: "invalid_arguments",
      toolId: ECHO,
      call: (h) => h.call(ECHO, { text: 42 }),
      neverRan: ECHO,
    },
    {
      name: "arguments with an extra key",
      reason: "invalid_arguments",
      toolId: ECHO,
      call: (h) => h.call(ECHO, { text: "x", extra: SECRET_KEY }),
      neverRan: ECHO,
    },
    {
      name: "a disabled tool",
      reason: "disabled",
      toolId: ECHO,
      setup: (h) => {
        h.registry.setEnabled(ECHO, false);
      },
      call: (h) => h.call(ECHO, { text: "x" }),
      neverRan: ECHO,
    },
    {
      name: "a missing permission",
      reason: "permission_denied",
      toolId: NEEDS_PERMISSION,
      call: (h) => h.call(NEEDS_PERMISSION),
      neverRan: NEEDS_PERMISSION,
    },
    {
      name: "a medium-risk tool under the real default policy",
      reason: "policy_denied",
      toolId: MEDIUM,
      call: (h) => h.call(MEDIUM),
      neverRan: MEDIUM,
    },
  ];

  it.each(cases)("$name is rejected with $reason", async (testCase) => {
    const h = createHarness();
    testCase.setup?.(h);

    const result = await h.executor.execute(
      testCase.call(h),
      h.scope(1, testCase.scope?.(h) ?? {}),
    );

    expect(result.outcome).toEqual({ status: "rejected", reason: testCase.reason });
    expect(result.message.isError).toBe(true);
    expectNoSentinels(result.message.content);
    expect(result.message.content).not.toContain("test.missing");
    const row = onlyExecution(h);
    expect(row).toMatchObject({
      status: "rejected",
      rejectionReason: testCase.reason,
      toolId: testCase.toolId,
    });
    if (testCase.neverRan !== undefined) expect(h.executeCalls[testCase.neverRan]).toBeUndefined();
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it("rejects a call when the run was already cancelled, without running the tool", async () => {
    const h = createHarness();
    h.runAbort.abort();

    const result = await h.executor.execute(h.call(ECHO, { text: "x" }), h.scope(1));

    expect(["cancelled", "rejected"]).toContain(result.outcome.status);
    expect(h.executeCalls[ECHO]).toBeUndefined();
    expect(h.repositories.toolExecutions.listByRun(h.runId)).toHaveLength(1);
  });
});

describe("tool execution: limits", () => {
  it("records timed_out when a tool outlives its timeout, and aborts the tool", async () => {
    const h = createHarness();

    const pending = h.executor.execute(h.call(HANGING), h.scope(1));
    await flush();
    expect(onlyExecution(h).status).toBe("running");
    h.scheduler.fireAll();
    const result = await pending;
    await flush();

    expect(result.outcome).toEqual({ status: "timed_out" });
    expect(result.message.isError).toBe(true);
    expectNoSentinels(result.message.content);
    expect(onlyExecution(h)).toMatchObject({ status: "timed_out" });
    expectNoSentinels(h.logLines.join("\n"));
  });

  it("records timed_out for a tool that ignores the abort, and drops its late result", async () => {
    const h = createHarness();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const pending = h.executor.execute(h.call(STUBBORN), h.scope(1));
      await flush();
      h.scheduler.fireAll();
      const result = await pending;

      h.gates.stubborn.resolve({ late: NOTE_BODY });
      await flush();

      expect(result.outcome).toEqual({ status: "timed_out" });
      const row = onlyExecution(h);
      expect(row.status).toBe("timed_out");
      expect(unhandled).not.toHaveBeenCalled();
      expectNoSentinels(JSON.stringify(storedRows(h)));
      expectNoSentinels(h.logLines.join("\n"));
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("records cancelled when the run aborts mid-tool", async () => {
    const h = createHarness();

    const pending = h.executor.execute(h.call(HANGING), h.scope(1));
    await flush();
    h.runAbort.abort();
    const result = await pending;

    expect(result.outcome).toEqual({ status: "cancelled" });
    expect(onlyExecution(h)).toMatchObject({ status: "cancelled" });
    expect(h.scheduler.pendingCount()).toBe(0);
    expectNoSentinels(result.message.content);
  });

  it("records failed with tool_threw when the tool throws, and hides the error text", async () => {
    const h = createHarness();

    const result = await h.executor.execute(h.call(THROWING), h.scope(1));

    expect(result.outcome).toEqual({ status: "failed", code: "tool_threw" });
    expect(result.message.isError).toBe(true);
    expectNoSentinels(result.message.content);
    expect(onlyExecution(h)).toMatchObject({ status: "failed", failureCode: "tool_threw" });
    expectNoSentinels(JSON.stringify(storedRows(h)));
    expectNoSentinels(h.logLines.join("\n"));
  });
});

describe("tool execution: hostile results stay bounded", () => {
  it("bounds a result that expands when escaped, and stores the real framed length", async () => {
    const h = createHarness();
    const cap = 20_000;
    const hostile = "<".repeat(30_000);
    const gate = deferred<JsonValue>();
    gate.resolve({ text: hostile });
    h.gates.scripted = gate;

    const result = await h.executor.execute(h.call(SCRIPTED, {}), h.scope(1));

    expect(result.outcome).toMatchObject({ status: "succeeded", truncated: true });
    expect(result.message.content.length).toBeLessThan(cap + 1_000);
    expect(result.message.content.split("</anton:tool-result>")).toHaveLength(2);
    expect(onlyExecution(h).resultChars).toBe(result.message.content.length);
  });
});

describe("tool execution: privacy", () => {
  it("keeps arguments, results and error text out of every row and every log line", async () => {
    const h = createHarness();
    const poisoned = `${SECRET_KEY} ${NOTE_BODY}`;

    await h.executor.execute(h.call(ECHO, { text: poisoned }), h.scope(1));
    await h.executor.execute(h.call(ECHO, { text: 42, key: poisoned }, "call_2"), h.scope(2));
    await h.executor.execute(h.call(THROWING, {}, "call_3"), h.scope(3));
    await h.executor.execute(h.call(`${SECRET_KEY}.unknown`, {}, "call_4"), h.scope(4));
    const timedOut = h.executor.execute(h.call(HANGING, {}, "call_5"), h.scope(5));
    await flush();
    h.scheduler.fireAll();
    await timedOut;
    await flush();

    const rows = JSON.stringify(storedRows(h));
    const logs = h.logLines.join("\n");
    expect(storedRows(h)).toHaveLength(5);
    expect(logs.length).toBeGreaterThan(0);
    for (const dump of [rows, logs]) {
      expectNoSentinels(dump);
      expect(dump).not.toContain("dentist");
      expect(dump).not.toContain("sk-test-");
    }
  });
});

describe("tool execution: idempotency", () => {
  it("runs the tool once when two calls share a call ordinal, and rejects the second", async () => {
    const h = createHarness();

    const first = h.executor.execute(h.call(SCRIPTED, {}, "call_a"), h.scope(1));
    const second = h.executor.execute(h.call(SCRIPTED, {}, "call_b"), h.scope(1));
    await flush();
    h.gates.scripted.resolve("done");
    const results: ToolExecutionResult[] = await Promise.all([first, second]);

    expect(h.executeCalls[SCRIPTED]).toBe(1);
    const statuses = results.map((result) => result.outcome.status);
    expect(statuses.sort()).toEqual(["rejected", "succeeded"]);
    const rejected = results.find((result) => result.outcome.status === "rejected");
    expect(rejected?.outcome).toEqual({ status: "rejected", reason: "duplicate_call" });
    expect(h.repositories.toolExecutions.listByRun(h.runId)).toHaveLength(1);
  });

  it("rejects a repeated ordinal after the first call finished, without running it again", async () => {
    const h = createHarness();
    await h.executor.execute(h.call(ECHO, { text: "x" }), h.scope(1));

    const again = await h.executor.execute(h.call(ECHO, { text: "x" }), h.scope(1));

    expect(again.outcome).toEqual({ status: "rejected", reason: "duplicate_call" });
    expect(h.executeCalls[ECHO]).toBe(1);
  });

  it("runs a reused provider call id normally when the ordinal is new", async () => {
    const h = createHarness();

    const first = await h.executor.execute(h.call(ECHO, { text: "a" }, "call_same"), h.scope(1));
    const second = await h.executor.execute(h.call(ECHO, { text: "b" }, "call_same"), h.scope(2));

    expect(first.outcome.status).toBe("succeeded");
    expect(second.outcome.status).toBe("succeeded");
    expect(h.executeCalls[ECHO]).toBe(2);
    expect(h.repositories.toolExecutions.listByRun(h.runId)).toHaveLength(2);
  });
});

describe("tool execution: infrastructure faults", () => {
  it("throws ToolPipelineError and runs nothing when the intent cannot be recorded", async () => {
    const baseline = createHarness();
    const failing: ChatRepositories["toolExecutions"] = {
      ...baseline.repositories.toolExecutions,
      begin: () => {
        throw new Error(`disk full at ${SECRET_KEY}`);
      },
    };
    const h = createHarness({ executionsOverride: failing });

    const outcome = await h.executor
      .execute(h.call(ECHO, { text: "x" }), h.scope(1))
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(ToolPipelineError);
    expect((outcome as ToolPipelineError).code).toBe("intent_not_recorded");
    expect((outcome as Error).message).not.toContain(SECRET_KEY);
    expect(h.executeCalls[ECHO]).toBeUndefined();
    expectNoSentinels(h.logLines.join("\n"));
  });
});

describe("tool execution: crash recovery", () => {
  it("marks a running call interrupted at startup, once, and never executes it", async () => {
    const h = createHarness();
    const ids = createIdGenerator();
    const clock = new ManualClock();
    const running = h.repositories.toolExecutions.begin({
      id: ids.next("exec"),
      runId: h.runId,
      idempotencyKey: `${h.runId}:1`,
      toolId: ECHO,
      argumentsHash: "b".repeat(64),
    });
    h.repositories.runs.transition(h.runId, {
      expected: "received",
      next: "context_building",
      reason: "request_sent",
    });
    expect(h.repositories.toolExecutions.get(running.id)?.status).toBe("running");
    h.db.close();

    // A restart: a new connection to the same file, and the startup composition.
    const restarted = openDatabase({ path: h.databasePath });
    openDatabases.push(restarted);
    const lines: string[] = [];
    const logger = createLogger({ level: "info" }, { write: (line) => lines.push(line) });
    const first = createChatServices({
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      database: restarted,
      provider: undefined,
      logger,
      clock,
      ids,
    });
    const afterFirst = first.repositories.toolExecutions.get(running.id);
    await first.shutdown();
    const second = createChatServices({
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      database: restarted,
      provider: undefined,
      logger,
      clock,
      ids,
    });
    const afterSecond = second.repositories.toolExecutions.get(running.id);
    await second.shutdown();

    expect(afterFirst?.status).toBe("interrupted");
    expect(afterFirst?.completedAt).not.toBeNull();
    expect(afterSecond).toEqual(afterFirst);
    expect(first.repositories.runs.get(h.runId)?.status).toBe("interrupted");
    expect(h.executeCalls[ECHO]).toBeUndefined();
    const counts = lines
      .map((line) => JSON.parse(line) as { interruptedToolExecutions?: number })
      .flatMap((fields) =>
        fields.interruptedToolExecutions === undefined ? [] : [fields.interruptedToolExecutions],
      );
    expect(counts).toEqual([1, 0]);
  });
});
