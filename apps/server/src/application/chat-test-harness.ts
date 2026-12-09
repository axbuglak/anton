import {
  createSqliteChatRepositories,
  migrateDatabase,
  openDatabase,
  type SqliteDatabase,
} from "@anton/database";
import type {
  AntonEvent,
  AntonEventInput,
  ChatRepositories,
  EventBus,
  IdGenerator,
  NewMessage,
  NewRun,
  Permission,
  Run,
  RunChange,
  StatusChange,
  StoredMessage,
} from "@anton/domain";
import type { AgentLimits, ToolExecutor, ToolSelector } from "@anton/agent-runtime";
import { DEFAULT_AGENT_LIMITS, createRedactor } from "@anton/agent-runtime";
import { FakeProvider } from "@anton/model-providers";
import type {
  FakeProviderOptions,
  FakeScript,
  GenerateOptions,
  ModelProvider,
  ModelStreamEvent,
} from "@anton/model-providers";
import { isTerminalEvent } from "@anton/shared";
import type { ToolCatalog } from "@anton/tool-registry";
import { afterEach, expect } from "vitest";
import { ManualClock } from "../events/event-bus.test-support.js";
import { createInMemoryEventBus } from "../events/in-memory-event-bus.js";
import type { InMemoryEventBus } from "../events/in-memory-event-bus.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import type { Logger } from "../logging/logger.js";
import type { ChatServiceWithIdle, ScheduleTimeout } from "./chat-service.js";
import type { RetrievalSettings } from "./retrieval-for-run.js";
import { createChatService } from "./send-message.js";
import {
  TEST_CONTEXT_BUDGET_TOKENS,
  TEST_SYSTEM_PROMPT,
  testRedactor,
} from "./chat-defaults.test-support.js";

// Test-only wiring shared by the send-message tests. It imports a test runner, so the build
// excludes it (see tsconfig.build.json).

const MAX_WAIT_TICKS = 1_000;

/** Throws to simulate a failing repository operation. Each hook runs before the real call. */
export interface RepositoryFaults {
  append?(input: NewMessage): void;
  listRecent?(): void;
  transitionStatus?(change: StatusChange): void;
  rename?(title: string): void;
  /** Runs before the real run repository call, like the message hooks. */
  createRun?(input: NewRun): void;
  transitionRun?(runId: string, change: RunChange): void;
}

export interface ChatHarnessOptions {
  readonly repositoryFaults?: RepositoryFaults;
  /** Runs before every publish and may throw, to simulate a bus that refuses events. */
  readonly publishFault?: (input: AntonEventInput) => void;
  readonly providerOptions?: FakeProviderOptions;
  /** Called after each accepted event, on the publisher's stack like a bus listener. */
  readonly onEvent?: (event: AntonEvent) => void;
  /** Replaces the fake for behavior it cannot script, such as a stream that ignores the abort. */
  readonly customProvider?: ModelProvider;
  /** Replaces the real timer of the run deadline, so a test fires it by hand. */
  readonly scheduleTimeout?: ScheduleTimeout;
  /** Stored on every run. Absent means null, like the dev fake. */
  readonly modelId?: string;
  /** Tools and their executor. Both absent means no tools, like a server without a catalog. */
  readonly toolCatalog?: ToolCatalog;
  readonly toolExecutor?: ToolExecutor;
  /** Chooses the tools offered per request. Absent: every permitted tool of the catalog. */
  readonly toolSelector?: ToolSelector;
  /**
   * Builds the catalog and a real executor over the harness's own storage, clock and ids (an
   * executor needs the repositories that only exist inside the harness). Wins over the two above.
   */
  readonly toolStack?: (parts: ToolStackParts) => ToolStack;
  /** Permissions every run holds. Absent: none, like the composition root without a vault. */
  readonly grantedPermissions?: ReadonlySet<Permission>;
  /** Overrides on top of the harness defaults (no transient retry, so scripted errors fail once). */
  readonly agentLimits?: Partial<AgentLimits>;
  /** Replaces the retry delay timer, so a test fires it by hand. */
  readonly scheduleRetry?: ScheduleTimeout;
  readonly runResultBudgetChars?: number;
  /** Replaces the test budget, such as a tiny one to reach the over-budget path. */
  readonly contextBudgetTokens?: number;
  /** Exact secrets the redactor masks, like the composition root's configured literals. */
  readonly redactionLiterals?: readonly string[];
  /** Retrieval into context (P4-08). Absent: off, like a server without a vault. */
  /** Built over the harness's own database, so the index and the chat share one connection. */
  readonly retrieval?: (parts: ToolStackParts) => RetrievalSettings;
}

export interface ToolStackParts {
  readonly db: SqliteDatabase;
  readonly repositories: ChatRepositories;
  readonly clock: ManualClock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
}

export interface ToolStack {
  readonly catalog: ToolCatalog;
  readonly executor: ToolExecutor;
}

/** A scripted retryable error must fail the run once, unless a test asks for the retry. */
const HARNESS_AGENT_LIMITS: AgentLimits = { ...DEFAULT_AGENT_LIMITS, maxTransientRetries: 0 };

export interface ChatHarness {
  /** The clock every part of the run reads, so a test can move time. */
  readonly clock: ManualClock;
  readonly provider: FakeProvider;
  /** The options the service passed to `provider.stream`, in call order. */
  readonly streamOptions: readonly GenerateOptions[];
  readonly service: ChatServiceWithIdle;
  readonly bus: InMemoryEventBus;
  readonly db: SqliteDatabase;
  /** Repositories without fault injection, for reading back what was stored. */
  readonly storage: ChatRepositories;
  /** Every event the bus accepted, in publish order. */
  readonly events: readonly AntonEvent[];
  /** Captured log lines as JSON text. */
  readonly logs: readonly string[];
  readonly unhandledRejections: readonly unknown[];
  createConversation(): string;
  messagesOf(conversationId: string): StoredMessage[];
  eventsOf(runId: string): AntonEvent[];
  /** The stored run, read without fault injection. Fails the test when there is none. */
  runOf(runId: string): Run;
  /** The stored history of a run as `from -> to (reason)` lines, for exact assertions. */
  transitionsOf(runId: string): string[];
  /** Everything persisted, as text, for leak checks. */
  rawStoredText(): string;
  waitUntil(predicate: () => boolean): Promise<void>;
  /** Resolves once the run published its terminal event and its slot is released. */
  /** `maxTicks` is for tests with real disk or index work. */
  waitForRun(runId: string, maxTicks?: number): Promise<void>;
  dispose(): void;
}

export function createChatHarness(options: ChatHarnessOptions = {}): ChatHarness {
  const clock = new ManualClock();
  const ids = createIdGenerator();
  const db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  const storage = createSqliteChatRepositories(db, { clock, ids });
  const repositories = withRepositoryFaults(storage, options.repositoryFaults ?? {});

  const bus = createInMemoryEventBus({ clock, onListenerError: () => undefined });
  const events: AntonEvent[] = [];
  const recordingBus = createRecordingBus(bus, events, options);

  const provider = new FakeProvider(options.providerOptions);
  const streamOptions: GenerateOptions[] = [];
  const logs: string[] = [];

  const logger = createCapturingLogger(logs);
  const toolStack = options.toolStack?.({ db, repositories: storage, clock, ids, logger });
  const toolCatalog = toolStack?.catalog ?? options.toolCatalog;
  const toolExecutor = toolStack?.executor ?? options.toolExecutor;

  const retrieval = options.retrieval?.({ db, repositories: storage, clock, ids, logger });

  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const service = createChatService({
    provider: recordStreamOptions(options.customProvider ?? provider, streamOptions),
    systemPrompt: TEST_SYSTEM_PROMPT,
    contextBudgetTokens: options.contextBudgetTokens ?? TEST_CONTEXT_BUDGET_TOKENS,
    redactor:
      options.redactionLiterals === undefined
        ? testRedactor
        : createRedactor({ literals: options.redactionLiterals }),
    repositories,
    bus: recordingBus,
    clock,
    ids,
    logger,
    ...(options.modelId === undefined ? {} : { modelId: options.modelId }),
    ...(options.scheduleTimeout === undefined ? {} : { scheduleTimeout: options.scheduleTimeout }),
    ...(options.scheduleRetry === undefined ? {} : { scheduleRetry: options.scheduleRetry }),
    ...(toolCatalog === undefined ? {} : { toolCatalog }),
    ...(toolExecutor === undefined ? {} : { toolExecutor }),
    ...(options.toolSelector === undefined ? {} : { toolSelector: options.toolSelector }),
    ...(retrieval === undefined ? {} : { retrieval }),
    ...(options.grantedPermissions === undefined
      ? {}
      : { grantedPermissions: options.grantedPermissions }),
    ...(options.runResultBudgetChars === undefined
      ? {}
      : { runResultBudgetChars: options.runResultBudgetChars }),
    agentLimits: { ...HARNESS_AGENT_LIMITS, ...options.agentLimits },
  });

  return {
    clock,
    provider,
    streamOptions,
    service,
    bus,
    db,
    storage,
    events,
    logs,
    unhandledRejections,
    createConversation: () => storage.conversations.create({}).id,
    messagesOf: (conversationId) => [
      ...storage.messages.list(conversationId, { limit: 200 }).items,
    ],
    eventsOf: (runId) => events.filter((event) => event.runId === runId),
    runOf: (runId) => defined(storage.runs.get(runId) ?? undefined),
    transitionsOf: (runId) => describeTransitions(storage, runId),
    rawStoredText: () =>
      JSON.stringify(db.prepare("SELECT content_json, provider_metadata_json FROM messages").all()),
    waitUntil,
    waitForRun: async (runId, maxTicks) => {
      await waitUntil(
        () => events.some((event) => event.runId === runId && isTerminalEvent(event)),
        maxTicks,
      );
      await service.whenIdle();
    },
    dispose: () => {
      process.off("unhandledRejection", onUnhandled);
      bus.close();
      db.close();
    },
  };
}

/** A scripted answer: text chunks, usage, then a normal stop. */
export function textScript(...chunks: string[]): FakeScript {
  return [
    ...chunks.map((text) => ({ type: "text-delta", text }) as const),
    { type: "usage", usage: { inputTokens: 3, outputTokens: 2 } },
    { type: "done", finishReason: "stop" },
  ];
}

/** Text chunks, then a stream that never ends by itself: only a cancel or abort stops it. */
export function stallingScript(...chunks: string[]): FakeScript {
  return [...chunks.map((text) => ({ type: "text-delta", text }) as const), { type: "stall" }];
}

/**
 * A provider that plays fixed events and ignores the abort signal, for races the fake cannot
 * produce because it checks the signal before every step.
 */
export function signalIgnoringProvider(events: readonly ModelStreamEvent[]): ModelProvider {
  return {
    id: "signal-ignoring",
    getCapabilities: () => Promise.reject(new Error("not used")),
    generate: () => Promise.reject(new Error("not used")),
    // eslint-disable-next-line @typescript-eslint/require-await -- an async generator needs no await
    stream: async function* () {
      yield* events;
    },
  };
}

/** A provider whose stream never yields and never ends, and which ignores the abort signal. */
export function neverYieldingProvider(): ModelProvider & { readonly returnCalls: () => number } {
  let returnCalls = 0;
  return {
    id: "never-yielding",
    getCapabilities: () => Promise.reject(new Error("not used")),
    generate: () => Promise.reject(new Error("not used")),
    stream: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<ModelStreamEvent>>(() => undefined),
        return: () => {
          returnCalls += 1;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    }),
    returnCalls: () => returnCalls,
  };
}

/**
 * A provider that plays fixed events and then fails when the consumer closes the iterator, like
 * an adapter whose cleanup throws.
 */
export function throwingReturnProvider(
  events: readonly ModelStreamEvent[],
  error: Error,
): ModelProvider {
  return {
    id: "throwing-return",
    getCapabilities: () => Promise.reject(new Error("not used")),
    generate: () => Promise.reject(new Error("not used")),
    stream: () => {
      let index = 0;
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            const value = events[index];
            index += 1;
            return Promise.resolve(
              value === undefined
                ? { done: true as const, value: undefined }
                : { done: false as const, value },
            );
          },
          return: () => Promise.reject(error),
        }),
      };
    },
  };
}

/** Collects scheduled callbacks, so a test decides when the deadline fires. */
export interface ManualTimeouts {
  readonly schedule: ScheduleTimeout;
  /** Delays of every timer ever scheduled. */
  readonly delays: readonly number[];
  /** Timers scheduled and neither fired nor cancelled. */
  pending(): number;
  fireAll(): void;
}

export function createManualTimeouts(): ManualTimeouts {
  const delays: number[] = [];
  const active = new Set<() => void>();
  return {
    delays,
    schedule: (callback, delayMs) => {
      delays.push(delayMs);
      active.add(callback);
      return () => {
        active.delete(callback);
      };
    },
    pending: () => active.size,
    fireAll: () => {
      for (const callback of [...active]) {
        active.delete(callback);
        callback();
      }
    },
  };
}

/**
 * Registers the cleanup and returns the factory. After each test every run is shut down and no
 * unhandled rejection may have happened.
 */
export function useChatHarness(): (options?: ChatHarnessOptions) => ChatHarness {
  const open: ChatHarness[] = [];
  afterEach(async () => {
    for (const harness of open.splice(0)) {
      try {
        await harness.service.shutdown();
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(harness.unhandledRejections).toEqual([]);
      } finally {
        harness.dispose();
      }
    }
  });
  return (options) => {
    const harness = createChatHarness(options);
    open.push(harness);
    return harness;
  };
}

/**
 * The contract of every run: events of the run have seq 1..n without gaps, and exactly one of
 * them is terminal and it is the last. Returns the events for further assertions.
 */
export function expectSingleTerminal(events: readonly AntonEvent[], runId: string): AntonEvent[] {
  const runEvents = events.filter((event) => event.runId === runId);
  expect(runEvents.map((event) => event.seq)).toEqual(runEvents.map((_, index) => index + 1));
  expect(runEvents.filter(isTerminalEvent)).toHaveLength(1);
  const last = runEvents.at(-1);
  expect(last !== undefined && isTerminalEvent(last)).toBe(true);
  expect(runEvents[0]?.type).toBe("run.started");
  return runEvents;
}

/** A client that subscribes after the run finds a closed run, which proves a terminal event was published. */
export function expectRunEnded(bus: EventBus, runId: string): void {
  const result = bus.subscribe(runId, { onEvent: () => undefined, onClose: () => undefined });
  expect(result.status === "subscribed" && result.runEnded).toBe(true);
}

export function withRepositoryFaults(
  base: ChatRepositories,
  faults: RepositoryFaults,
): ChatRepositories {
  return {
    conversations: {
      ...base.conversations,
      rename: (id, title) => {
        faults.rename?.(title);
        return base.conversations.rename(id, title);
      },
    },
    messages: {
      ...base.messages,
      append: (input) => {
        faults.append?.(input);
        return base.messages.append(input);
      },
      listRecent: (conversationId, limit) => {
        faults.listRecent?.();
        return base.messages.listRecent(conversationId, limit);
      },
      transitionStatus: (conversationId, messageId, change) => {
        faults.transitionStatus?.(change);
        return base.messages.transitionStatus(conversationId, messageId, change);
      },
    },
    runs: {
      ...base.runs,
      create: (input) => {
        faults.createRun?.(input);
        return base.runs.create(input);
      },
      transition: (runId, change) => {
        faults.transitionRun?.(runId, change);
        return base.runs.transition(runId, change);
      },
    },
    toolExecutions: base.toolExecutions,
    approvals: base.approvals,
  };
}

function createRecordingBus(
  bus: EventBus,
  events: AntonEvent[],
  options: ChatHarnessOptions,
): EventBus {
  return {
    publish: (input) => {
      options.publishFault?.(input);
      const event = bus.publish(input);
      events.push(event);
      options.onEvent?.(event);
      return event;
    },
    subscribe: (runId, listener, subscribeOptions) =>
      bus.subscribe(runId, listener, subscribeOptions),
  };
}

function recordStreamOptions(provider: ModelProvider, seen: GenerateOptions[]): ModelProvider {
  return {
    id: provider.id,
    getCapabilities: () => provider.getCapabilities(),
    generate: (request, generateOptions) => provider.generate(request, generateOptions),
    stream: (request, generateOptions = {}) => {
      seen.push(generateOptions);
      return provider.stream(request, generateOptions);
    },
  };
}

function createCapturingLogger(lines: string[]): Logger {
  const write =
    (level: string) =>
    (fields: Readonly<Record<string, unknown>>, message: string): void => {
      lines.push(JSON.stringify({ level, message, ...fields }));
    };
  const logger: Logger = {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    child: () => logger,
  };
  return logger;
}

async function waitUntil(predicate: () => boolean, maxTicks = MAX_WAIT_TICKS): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick += 1) {
    if (predicate()) {
      return;
    }
    // Real timers every so often, so real disk work can finish between polls.
    await new Promise<void>((resolve) => {
      if (tick % 50 === 49) setTimeout(resolve, 5);
      else setImmediate(resolve);
    });
  }
  throw new Error("The awaited condition was not reached.");
}

/** The first event of a type, narrowed to its variant. Fails the test when there is none. */
export function findEvent<T extends AntonEvent["type"]>(
  events: readonly AntonEvent[],
  type: T,
): Extract<AntonEvent, { type: T }> {
  const found = events.find(
    (event): event is Extract<AntonEvent, { type: T }> => event.type === type,
  );
  if (found === undefined) {
    throw new Error(`No ${type} event was published.`);
  }
  return found;
}

/** The text of a stored assistant or user message. */
export function storedText(stored: StoredMessage): string {
  const { message } = stored;
  if (message.role === "system" || message.role === "tool") {
    return message.content;
  }
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** A provider whose stream yields `textBefore` (if any) and then throws, like a broken adapter. */
export function failingProvider(error: Error, textBefore = ""): ModelProvider {
  return {
    id: "failing",
    getCapabilities: () => Promise.reject(new Error("not used")),
    generate: () => Promise.reject(new Error("not used")),
    // eslint-disable-next-line @typescript-eslint/require-await -- an async generator needs no await
    stream: async function* () {
      if (textBefore !== "") {
        yield { type: "text-delta", text: textBefore };
      }
      throw error;
    },
  };
}

/** `from -> to (reason)` per stored transition, with `-` for the first row's missing origin. */
export function describeTransitions(repositories: ChatRepositories, runId: string): string[] {
  return repositories.runs
    .listTransitions(runId)
    .map((row) => `${row.from ?? "-"} -> ${row.to} (${row.reason})`);
}

/** Narrows a lookup that the test knows succeeded, with a failure that names the problem. */
export function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("Expected a value, got undefined.");
  }
  return value;
}
