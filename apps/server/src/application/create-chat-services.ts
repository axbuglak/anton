import {
  createDefaultPolicyGate,
  createRealScheduler,
  createToolExecutor,
} from "@anton/agent-runtime";
import type { AgentLimits, Redactor, ToolExecutor } from "@anton/agent-runtime";
import { createSqliteChatRepositories } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { ChatRepositories, Clock, EventBus, IdGenerator } from "@anton/domain";
import type { ModelProvider } from "@anton/model-providers";
import type { ToolCatalog } from "@anton/tool-registry";
import { createSystemClock } from "../clock/system-clock.js";
import { createInMemoryEventBus } from "../events/in-memory-event-bus.js";
import type { InMemoryEventBus } from "../events/in-memory-event-bus.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import type { Logger } from "../logging/logger.js";
import type { ChatService, ChatServiceDeps, SystemPrompt } from "./chat-service.js";
import { describeError } from "./log-fields.js";
import { reconcileInterruptedRuns } from "./reconcile-interrupted-runs.js";
import { createChatService } from "./send-message.js";

export interface ChatServicesDeps {
  readonly database: SqliteDatabase;
  /** Undefined when no gateway is configured: the chat service is then not built. */
  readonly provider: ModelProvider | undefined;
  readonly logger: Logger;
  readonly systemPrompt: SystemPrompt;
  /** The configured model, recorded on every run. Omit it (null) when there is none, like the dev fake. */
  readonly modelId?: string | null;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** Absent means no tools and no executor: one model call per run (P2 behaviour). */
  readonly toolCatalog?: ToolCatalog;
  /** Bounds of one agent run. They apply with or without tools: the caller owns the config. */
  readonly agentLimits?: AgentLimits;
  /** Cap on one tool result sent to the model. Defaults to the pipeline's own default. */
  readonly maxToolResultChars?: number;
  /** Total characters of tool results one run may send to the model. Defaults to the loop's own. */
  readonly runResultBudgetChars?: number;
  /** Estimated input tokens one request aims for. */
  readonly contextBudgetTokens: number;
  /** Masks secrets in every outgoing request. Built once by the composition root. */
  readonly redactor: Redactor;
}

export interface ChatServices {
  /** Undefined without a provider, and the routes (P2-05) answer 503 then. */
  readonly chat: ChatService | undefined;
  readonly repositories: ChatRepositories;
  readonly bus: EventBus;
  /** Cancels active runs, then closes the bus. Safe to call more than once. */
  shutdown(): Promise<void>;
}

/**
 * Composes the chat repositories, the event bus and the send-message use case.
 *
 * It reconciles what a previous process left behind ONCE, here at creation: unfinished runs become
 * `interrupted` and `streaming` messages `failed`. Call it only at startup, before the server
 * listens and before any run exists (ADR-0013, ADR-0020).
 */
export function createChatServices(deps: ChatServicesDeps): ChatServices {
  const { database, provider, logger } = deps;
  const clock = deps.clock ?? createSystemClock();
  const ids = deps.ids ?? createIdGenerator();

  const repositories = createSqliteChatRepositories(database, { clock, ids });
  const bus = createInMemoryEventBus({
    clock,
    // Only a code or class name is logged: an error message can quote event text.
    onListenerError: (error, { runId, seq }) => {
      logger.warn({ ...describeError(error), runId, seq }, "Event listener failed");
    },
  });

  reconcileInterruptedRuns(repositories, logger);

  const toolExecutor = createExecutor(deps, { repositories, clock, ids });
  const chat =
    provider === undefined
      ? undefined
      : createChatService({
          provider,
          repositories,
          bus,
          clock,
          ids,
          logger,
          systemPrompt: deps.systemPrompt,
          contextBudgetTokens: deps.contextBudgetTokens,
          redactor: deps.redactor,
          ...(deps.modelId === undefined ? {} : { modelId: deps.modelId }),
          ...(deps.agentLimits === undefined ? {} : { agentLimits: deps.agentLimits }),
          ...toolDeps(deps, toolExecutor),
        });

  return {
    chat,
    repositories,
    bus,
    shutdown: () => shutdownChatServices(chat, bus),
  };
}

/** No catalog, no executor: a server without tools never builds the tool pipeline. */
function createExecutor(
  deps: ChatServicesDeps,
  parts: {
    readonly repositories: ChatRepositories;
    readonly clock: Clock;
    readonly ids: IdGenerator;
  },
): ToolExecutor | undefined {
  if (deps.toolCatalog === undefined) {
    return undefined;
  }
  return createToolExecutor({
    catalog: deps.toolCatalog,
    executions: parts.repositories.toolExecutions,
    // Low risk only, until the real policy engine (P5-01).
    policy: createDefaultPolicyGate(),
    clock: parts.clock,
    ids: parts.ids,
    // The app logger already takes structured fields first, like the ToolLogger contract.
    logger: deps.logger,
    scheduler: createRealScheduler(),
    ...(deps.maxToolResultChars === undefined ? {} : { maxResultChars: deps.maxToolResultChars }),
  });
}

/** The tool fields of the chat service. Empty without a catalog, which keeps the P2 behaviour. */
function toolDeps(
  deps: ChatServicesDeps,
  toolExecutor: ToolExecutor | undefined,
): Pick<
  ChatServiceDeps,
  "toolCatalog" | "toolExecutor" | "grantedPermissions" | "runResultBudgetChars"
> {
  if (deps.toolCatalog === undefined || toolExecutor === undefined) {
    return {};
  }
  return {
    toolCatalog: deps.toolCatalog,
    toolExecutor,
    ...(deps.runResultBudgetChars === undefined
      ? {}
      : { runResultBudgetChars: deps.runResultBudgetChars }),
    // Empty means default deny: nothing is granted until the permission model (P5).
    grantedPermissions: new Set(),
  };
}

/**
 * The runs end first, so their terminal events still reach the bus. The bus closes even when
 * the chat shutdown fails, and that failure is rethrown.
 */
export async function shutdownChatServices(
  chat: Pick<ChatService, "shutdown"> | undefined,
  bus: Pick<InMemoryEventBus, "close">,
): Promise<void> {
  try {
    await chat?.shutdown();
  } finally {
    bus.close();
  }
}
