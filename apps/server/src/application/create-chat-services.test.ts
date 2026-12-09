import { migrateDatabase, openDatabase, createSqliteChatRepositories } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { EventBusError, userMessage } from "@anton/domain";
import type { AntonEvent, AntonEventInput } from "@anton/domain";
import { FakeProvider } from "@anton/model-providers";
import type * as AgentRuntime from "@anton/agent-runtime";
import type { PolicyGate } from "@anton/agent-runtime";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TEST_CONTEXT_BUDGET_TOKENS,
  TEST_SYSTEM_PROMPT,
  testRedactor,
} from "./chat-defaults.test-support.js";
import { createSystemClock } from "../clock/system-clock.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { stallingScript, textScript } from "./chat-test-harness.js";
import { createChatServices, shutdownChatServices } from "./create-chat-services.js";
import { TOOL_DISCOVERY_DUPLICATE_MESSAGE } from "./tool-discovery.js";
import type { ChatServices } from "./create-chat-services.js";
import type { ChatServiceDeps } from "./chat-service.js";
import type * as SendMessage from "./send-message.js";

type AgentRuntimeModule = typeof AgentRuntime;
type SendMessageModule = typeof SendMessage;

// Spies that keep the real implementations: they record what the composition passes on.
const spies = vi.hoisted(() => ({
  executorDeps: [] as unknown[],
  chatDeps: [] as ChatServiceDeps[],
  discoveryDeps: [] as { grantedPermissions: ReadonlySet<unknown> }[],
}));

vi.mock("@anton/agent-runtime", async (importOriginal) => {
  const actual = await importOriginal<AgentRuntimeModule>();
  return {
    ...actual,
    createToolExecutor: (deps: Parameters<typeof actual.createToolExecutor>[0]) => {
      spies.executorDeps.push(deps);
      return actual.createToolExecutor(deps);
    },
    createSearchToolsTool: (deps: Parameters<typeof actual.createSearchToolsTool>[0]) => {
      spies.discoveryDeps.push(deps);
      return actual.createSearchToolsTool(deps);
    },
  };
});

vi.mock("./send-message.js", async (importOriginal) => {
  const actual = await importOriginal<SendMessageModule>();
  return {
    ...actual,
    createChatService: (deps: ChatServiceDeps) => {
      spies.chatDeps.push(deps);
      return actual.createChatService(deps);
    },
  };
});

const MAX_WAIT_TICKS = 1_000;
const SECRET_MARKER = "SECRET-listener-message";

const databases: SqliteDatabase[] = [];
const services: ChatServices[] = [];

afterEach(async () => {
  spies.executorDeps.length = 0;
  spies.chatDeps.length = 0;
  spies.discoveryDeps.length = 0;
  for (const created of services.splice(0)) {
    await created.shutdown();
  }
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function createMigratedDatabase(): SqliteDatabase {
  const database = openDatabase({ path: ":memory:" });
  migrateDatabase(database);
  databases.push(database);
  return database;
}

function createCapturingLogger() {
  const lines: string[] = [];
  const logger = createLogger({ level: "info" }, { write: (line) => lines.push(line) });
  return { logger, lines };
}

function setup(provider: FakeProvider | undefined, database = createMigratedDatabase()) {
  const { logger, lines } = createCapturingLogger();
  const created = createChatServices({
    database,
    provider,
    logger,
    systemPrompt: TEST_SYSTEM_PROMPT,
    contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
    redactor: testRedactor,
  });
  services.push(created);
  return { created, database, lines };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let tick = 0; tick < MAX_WAIT_TICKS; tick += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error("The awaited condition was not reached.");
}

function recordEvents(created: ChatServices, runId: string): AntonEvent[] {
  const events: AntonEvent[] = [];
  created.bus.subscribe(runId, {
    onEvent: (event) => events.push(event),
    onClose: () => undefined,
  });
  return events;
}

function startInput(runId: string): AntonEventInput {
  return {
    type: "run.started",
    version: 1,
    runId,
    conversationId: "conv_01ABC",
    payload: { userMessageId: "msg_01USER" },
  };
}

describe("createChatServices", () => {
  it("builds no chat service without a provider", () => {
    const { created } = setup(undefined);

    expect(created.chat).toBeUndefined();
    expect(created.repositories.conversations).toBeDefined();
  });

  it("runs a full send through the returned repositories and bus", async () => {
    const provider = new FakeProvider();
    provider.enqueue(textScript("Hel", "lo"));
    const { created } = setup(provider);
    const conversation = created.repositories.conversations.create({});

    const chat = created.chat;
    if (chat === undefined) throw new Error("expected a chat service");
    const { runId } = chat.sendMessage({ conversationId: conversation.id, text: "Hi" });
    const events = recordEvents(created, runId);
    await waitUntil(() => events.some((event) => event.type === "run.completed"));

    const stored = created.repositories.messages.list(conversation.id, { limit: 10 }).items;
    expect(stored.map((item) => item.status)).toEqual(["complete", "complete"]);
    expect(events.at(-1)?.type).toBe("run.completed");
  });

  it("fails messages left streaming at creation and recovers none the second time", () => {
    const database = createMigratedDatabase();
    const seed = createSqliteChatRepositories(database, {
      clock: createSystemClock(),
      ids: createIdGenerator(),
    });
    const conversation = seed.conversations.create({});
    seed.messages.append({
      conversationId: conversation.id,
      message: userMessage("draft"),
      status: "streaming",
    });

    const first = setup(undefined, database);
    const statuses = (): string[] =>
      first.created.repositories.messages
        .list(conversation.id, { limit: 10 })
        .items.map((item) => item.status);
    expect(statuses()).toEqual(["failed"]);
    expect(recoveredCounts(first.lines)).toEqual([1]);

    const second = setup(undefined, database);
    expect(recoveredCounts(second.lines)).toEqual([0]);
  });

  it("records the configured model on every run", () => {
    const provider = new FakeProvider();
    provider.enqueue(textScript("x"));
    const database = createMigratedDatabase();
    const { logger } = createCapturingLogger();
    const created = createChatServices({
      database,
      provider,
      logger,
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      modelId: "model-x",
    });
    services.push(created);
    const conversation = created.repositories.conversations.create({});
    const chat = created.chat;
    if (chat === undefined) throw new Error("expected a chat service");

    const { runId } = chat.sendMessage({ conversationId: conversation.id, text: "go" });

    expect(created.repositories.runs.get(runId)).toMatchObject({
      modelId: "model-x",
      providerId: provider.id,
    });
  });

  it("interrupts runs left unfinished at creation, once", () => {
    const database = createMigratedDatabase();
    const seed = createSqliteChatRepositories(database, {
      clock: createSystemClock(),
      ids: createIdGenerator(),
    });
    const conversation = seed.conversations.create({});
    const run = seed.runs.create({
      id: "run_01ABC",
      conversationId: conversation.id,
      providerId: "fake",
      modelId: null,
    });

    const first = setup(undefined, database);
    expect(first.created.repositories.runs.get(run.id)?.status).toBe("interrupted");
    expect(
      first.created.repositories.runs.listTransitions(run.id).map((row) => row.reason),
    ).toEqual(["accepted", "server_restart"]);
    expect(interruptedRunCounts(first.lines)).toEqual([1]);

    const second = setup(undefined, database);
    expect(interruptedRunCounts(second.lines)).toEqual([0]);
  });

  it("cancels an active stalled run on shutdown, then closes the bus", async () => {
    const provider = new FakeProvider();
    provider.enqueue(stallingScript("a"));
    const { created } = setup(provider);
    const conversation = created.repositories.conversations.create({});
    const chat = created.chat;
    if (chat === undefined) throw new Error("expected a chat service");
    const { runId } = chat.sendMessage({ conversationId: conversation.id, text: "go" });
    const events = recordEvents(created, runId);
    await waitUntil(() => events.some((event) => event.type === "assistant.delta"));

    await created.shutdown();

    expect(events.at(-1)?.type).toBe("run.cancelled");
    const assistant = created.repositories.messages.list(conversation.id, { limit: 10 }).items[1];
    expect(assistant?.status).toBe("cancelled");
    expect(busErrorCode(() => created.bus.publish(startInput("run_other")))).toBe("bus_closed");
  });

  it("shuts down more than once without error", async () => {
    const { created } = setup(new FakeProvider());

    await created.shutdown();
    await created.shutdown();
  });

  it("logs a failing listener by code and class only, never its message", async () => {
    const provider = new FakeProvider();
    provider.enqueue(textScript("x"));
    const { created, lines } = setup(provider);
    const conversation = created.repositories.conversations.create({});
    const chat = created.chat;
    if (chat === undefined) throw new Error("expected a chat service");
    const { runId } = chat.sendMessage({ conversationId: conversation.id, text: "go" });
    created.bus.subscribe(runId, {
      onEvent: () => {
        throw new Error(SECRET_MARKER);
      },
      onClose: () => undefined,
    });
    const events = recordEvents(created, runId);
    await waitUntil(() => events.some((event) => event.type === "run.completed"));

    const listenerLines = lines.filter((line) => line.includes("Event listener failed"));
    expect(listenerLines).toHaveLength(1);
    expect(JSON.parse(listenerLines[0] ?? "")).toMatchObject({ errorName: "Error", runId });
    expect(lines.join("\n")).not.toContain(SECRET_MARKER);
  });
});

describe("shutdownChatServices", () => {
  it("closes the bus and rethrows when the chat shutdown fails", async () => {
    const failure = new Error("chat shutdown failed");
    let busClosed = false;

    await expect(
      shutdownChatServices(
        { shutdown: () => Promise.reject(failure) },
        {
          close: () => {
            busClosed = true;
          },
        },
      ),
    ).rejects.toBe(failure);
    expect(busClosed).toBe(true);
  });
});

function recoveredCounts(lines: readonly string[]): number[] {
  return lines
    .map((line) => JSON.parse(line) as { failedMessages?: number })
    .flatMap((fields) => (fields.failedMessages === undefined ? [] : [fields.failedMessages]));
}

function interruptedRunCounts(lines: readonly string[]): number[] {
  return lines
    .map((line) => JSON.parse(line) as { interruptedRuns?: number })
    .flatMap((fields) => (fields.interruptedRuns === undefined ? [] : [fields.interruptedRuns]));
}

function busErrorCode(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof EventBusError ? error.code : undefined;
  }
  return undefined;
}

describe("createChatServices context composition", () => {
  it("hands the chat service the system prompt, the budget and the redactor it was given", () => {
    setup(new FakeProvider());

    const chatDeps = spies.chatDeps[0];
    expect(chatDeps?.systemPrompt).toBe(TEST_SYSTEM_PROMPT);
    expect(chatDeps?.contextBudgetTokens).toBe(TEST_CONTEXT_BUDGET_TOKENS);
    expect(chatDeps?.redactor).toBe(testRedactor);
  });
});

describe("createChatServices tool composition", () => {
  const LIMITS = {
    maxToolRounds: 3,
    maxToolExecutions: 5,
    maxWallClockMs: 60_000,
    maxTransientRetries: 0,
  };

  function setupWithCatalog() {
    const toolCatalog = createToolRegistry();
    const { logger } = createCapturingLogger();
    const created = createChatServices({
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      database: createMigratedDatabase(),
      provider: new FakeProvider(),
      logger,
      toolCatalog,
      agentLimits: LIMITS,
      maxToolResultChars: 123,
      runResultBudgetChars: 4567,
    });
    services.push(created);
    return { toolCatalog, created };
  }

  it("builds no executor and passes no tool fields without a catalog", () => {
    setup(new FakeProvider());

    expect(spies.executorDeps).toEqual([]);
    const chatDeps = spies.chatDeps[0];
    expect(chatDeps).toBeDefined();
    expect(chatDeps?.toolCatalog).toBeUndefined();
    expect(chatDeps?.toolExecutor).toBeUndefined();
    expect(chatDeps?.agentLimits).toBeUndefined();
    expect(chatDeps?.grantedPermissions).toBeUndefined();
  });

  it("hands the loop limits to the chat service even without a catalog", () => {
    const { logger } = createCapturingLogger();
    const created = createChatServices({
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      database: createMigratedDatabase(),
      provider: new FakeProvider(),
      logger,
      agentLimits: LIMITS,
    });
    services.push(created);

    expect(spies.executorDeps).toEqual([]);
    expect(spies.chatDeps[0]?.agentLimits).toEqual(LIMITS);
    expect(spies.chatDeps[0]?.toolCatalog).toBeUndefined();
  });

  it("builds the executor over the catalog with the configured result cap", () => {
    const { toolCatalog } = setupWithCatalog();

    expect(spies.executorDeps).toHaveLength(1);
    expect(spies.executorDeps[0]).toMatchObject({ catalog: toolCatalog, maxResultChars: 123 });
  });

  it("denies every call when no policy was injected (fail closed)", () => {
    setupWithCatalog();
    const { policy } = spies.executorDeps[0] as {
      policy: { evaluate(query: { tool: { risk: string } }): unknown };
    };

    for (const risk of ["low", "medium", "high"]) {
      expect(policy.evaluate({ tool: { risk } })).toEqual({
        decision: "deny",
        reason: "policy_error",
      });
    }
  });

  it("uses the injected policy as the executor's gate", () => {
    const injected: PolicyGate = {
      evaluate: () => ({ decision: "allow", reason: "low_risk_allowed" }),
    };
    const created = createChatServices({
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      database: createMigratedDatabase(),
      provider: new FakeProvider(),
      logger: createCapturingLogger().logger,
      toolCatalog: createToolRegistry(),
      policy: injected,
    });
    services.push(created);

    expect(spies.executorDeps.at(-1)).toMatchObject({ policy: injected });
  });

  it("hands the chat service the catalog, executor, limits and an empty granted set", () => {
    const { toolCatalog } = setupWithCatalog();

    const chatDeps = spies.chatDeps[0];
    expect(chatDeps?.toolCatalog).toBe(toolCatalog);
    expect(chatDeps?.toolExecutor).toBeDefined();
    expect(chatDeps?.agentLimits).toEqual(LIMITS);
    expect(chatDeps?.grantedPermissions?.size).toBe(0);
  });

  it("hands the chat service the per-run result budget, and none without a catalog", () => {
    setupWithCatalog();
    expect(spies.chatDeps[0]?.runResultBudgetChars).toBe(4567);

    spies.chatDeps.length = 0;
    setup(new FakeProvider());
    expect(spies.chatDeps[0]?.runResultBudgetChars).toBeUndefined();
  });

  it("hands the chat service one selector, and registers search_tools only with other tools", () => {
    const { toolCatalog } = setupWithCatalog();

    expect(spies.chatDeps[0]?.toolSelector).toBeDefined();
    expect(toolCatalog.get("search_tools")).toBeUndefined();
  });

  it("registers search_tools into a catalog that already has a tool", () => {
    const toolCatalog = createToolRegistry();
    toolCatalog.register(
      defineTool({
        id: "test.echo",
        description: "Echo.",
        input: z.strictObject({}),
        timeoutMs: 1_000,
        permissions: [],
        risk: "low",
        execute: () => Promise.resolve({}),
      }),
    );
    const { logger } = createCapturingLogger();
    services.push(
      createChatServices({
        systemPrompt: TEST_SYSTEM_PROMPT,
        contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
        redactor: testRedactor,
        database: createMigratedDatabase(),
        provider: new FakeProvider(),
        logger,
        toolCatalog,
      }),
    );

    expect(toolCatalog.get("search_tools")).toBeDefined();
  });

  it("throws when createChatServices runs twice on one registry", () => {
    const { toolCatalog } = setupWithCatalog();
    toolCatalog.register(
      defineTool({
        id: "test.echo",
        description: "Echo.",
        input: z.strictObject({}),
        timeoutMs: 1_000,
        permissions: [],
        risk: "low",
        execute: () => Promise.resolve({}),
      }),
    );
    const { logger } = createCapturingLogger();
    const build = () =>
      createChatServices({
        systemPrompt: TEST_SYSTEM_PROMPT,
        contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
        redactor: testRedactor,
        database: createMigratedDatabase(),
        provider: new FakeProvider(),
        logger,
        toolCatalog,
      });
    services.push(build());

    expect(build).toThrow(TOOL_DISCOVERY_DUPLICATE_MESSAGE);
  });

  it("uses one granted-permissions object for the executor, selector and loop", () => {
    const toolCatalog = createToolRegistry();
    toolCatalog.register(
      defineTool({
        id: "test.echo",
        description: "Echo.",
        input: z.strictObject({}),
        timeoutMs: 1_000,
        permissions: [],
        risk: "low",
        execute: () => Promise.resolve({}),
      }),
    );
    const { logger } = createCapturingLogger();
    services.push(
      createChatServices({
        systemPrompt: TEST_SYSTEM_PROMPT,
        contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
        redactor: testRedactor,
        database: createMigratedDatabase(),
        provider: new FakeProvider(),
        logger,
        toolCatalog,
      }),
    );

    expect(spies.discoveryDeps).toHaveLength(1);
    expect(spies.discoveryDeps[0]?.grantedPermissions).toBe(spies.chatDeps[0]?.grantedPermissions);
  });

  it("builds no selector without a catalog", () => {
    setup(new FakeProvider());

    expect(spies.chatDeps[0]?.toolSelector).toBeUndefined();
  });

  it("builds no chat service, and so no tool wiring, without a provider", () => {
    const { logger } = createCapturingLogger();
    const created = createChatServices({
      systemPrompt: TEST_SYSTEM_PROMPT,
      contextBudgetTokens: TEST_CONTEXT_BUDGET_TOKENS,
      redactor: testRedactor,
      database: createMigratedDatabase(),
      provider: undefined,
      logger,
      toolCatalog: createToolRegistry(),
    });
    services.push(created);

    expect(created.chat).toBeUndefined();
    expect(spies.chatDeps).toEqual([]);
  });
});
