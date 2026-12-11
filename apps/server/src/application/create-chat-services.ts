import {
  DEFAULT_MAX_OFFERED_TOOLS,
  createRealScheduler,
  createToolExecutor,
} from "@anton/agent-runtime";
import type {
  AgentLimits,
  ApprovalGate,
  PolicyGate,
  Redactor,
  ToolExecutor,
  ToolSelector,
} from "@anton/agent-runtime";
import { createSqliteChatRepositories } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type {
  AuditSink,
  ChatRepositories,
  Clock,
  EventBus,
  IdGenerator,
  Permission,
} from "@anton/domain";
import type { ModelProvider } from "@anton/model-providers";
import type { ToolMetadata, ToolRegistry } from "@anton/tool-registry";
import { createSystemClock } from "../clock/system-clock.js";
import { createInMemoryEventBus } from "../events/in-memory-event-bus.js";
import type { InMemoryEventBus } from "../events/in-memory-event-bus.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import type { Logger } from "../logging/logger.js";
import type {
  ApprovalControl,
  ChatService,
  ChatServiceDeps,
  SystemPrompt,
} from "./chat-service.js";
import { createToolDiscovery } from "./tool-discovery.js";
import { describeError } from "./log-fields.js";
import type { RetrievalSettings } from "./retrieval-for-run.js";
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
  /**
   * The audit trail (P5-05, ADR-0041), built over the SAME database. The repositories, the policy
   * step and the loop write through it. Absent: nothing is audited.
   */
  readonly audit?: AuditSink;
  /**
   * The policy decision point (P5-01). Absent means deny everything: a server that built tools
   * without a policy must not run any of them (fail closed).
   */
  readonly policy?: PolicyGate;
  /** Absent means no tools and no executor: one model call per run (P2 behaviour). */
  readonly toolCatalog?: ToolRegistry;
  /**
   * Permissions every run holds, until per-run grants arrive (P5). Default: none. The composition
   * root grants only what the registered tools need (ADR-0032: `memory.read` with a vault).
   */
  readonly grantedPermissions?: ReadonlySet<Permission>;
  /**
   * Built by the composition root over the SAME clock and ids as the repositories (ADR-0039).
   * Absent: `require_approval` stays a hard stop and runs never pause.
   */
  readonly approvals?: ApprovalWiring;
  /** Told when a run pauses for an approval (P7-05). Ids only. */
  readonly onApprovalRequired?: ChatServiceDeps["onApprovalRequired"];
  /** Cap on tool schemas per model request, `search_tools` included (P3-06). */
  readonly maxOfferedTools?: number;
  /**
   * Integration health for tool discovery (P7-06): false hides a tool from the model. Absent means
   * every tool is healthy.
   */
  readonly isToolHealthy?: (tool: ToolMetadata) => boolean;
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
  /** Retrieval into context (P4-08). Absent: off for every conversation. */
  readonly retrieval?: RetrievalSettings;
}

/** What the chat services need from the approval layer. The root builds it over `ApprovalService`. */
export interface ApprovalWiring {
  /** Creates the gate for the executor, once the repositories exist. */
  readonly createGate: (parts: {
    readonly approvals: ChatRepositories["approvals"];
    readonly catalog: ToolRegistry;
  }) => ApprovalGate;
  readonly control: ApprovalControl;
  /** Permissions only an approved call may hold. Offered, never granted to the run. */
  readonly perCallGrantable: ReadonlySet<Permission>;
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

  const repositories = createSqliteChatRepositories(database, {
    clock,
    ids,
    ...(deps.audit === undefined ? {} : { audit: deps.audit }),
  });
  const bus = createInMemoryEventBus({
    clock,
    // Only a code or class name is logged: an error message can quote event text.
    onListenerError: (error, { runId, seq }) => {
      logger.warn({ ...describeError(error), runId, seq }, "Event listener failed");
    },
  });

  reconcileInterruptedRuns(repositories, logger);

  // Empty means default deny: nothing is granted until the permission model (P5).
  const grantedPermissions: ReadonlySet<Permission> = deps.grantedPermissions ?? new Set();
  // Without an approval gate nothing can supply a per-call permission, so the model is offered
  // exactly what the run holds (and the selector shares the very same object).
  const offerablePermissions: ReadonlySet<Permission> =
    deps.approvals === undefined
      ? grantedPermissions
      : new Set([...grantedPermissions, ...deps.approvals.perCallGrantable]);
  const toolSelector = createSelector(deps, offerablePermissions);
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
          ...(deps.retrieval === undefined ? {} : { retrieval: deps.retrieval }),
          ...(deps.modelId === undefined ? {} : { modelId: deps.modelId }),
          ...(deps.agentLimits === undefined ? {} : { agentLimits: deps.agentLimits }),
          ...(deps.audit === undefined ? {} : { audit: deps.audit }),
          ...(deps.onApprovalRequired === undefined
            ? {}
            : { onApprovalRequired: deps.onApprovalRequired }),
          ...toolDeps(deps, toolExecutor, toolSelector, grantedPermissions),
          ...(deps.approvals === undefined || toolExecutor === undefined
            ? {}
            : { offerablePermissions, approvalControl: deps.approvals.control }),
        });

  return {
    chat,
    repositories,
    bus,
    shutdown: () => shutdownChatServices(chat, bus),
  };
}

const DENY_ALL_GATE: PolicyGate = {
  evaluate: () => ({ decision: "deny", reason: "policy_error" }),
};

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
  return createToolExecutor(
    {
      catalog: deps.toolCatalog,
      executions: parts.repositories.toolExecutions,
      policy: deps.policy ?? DENY_ALL_GATE,
      clock: parts.clock,
      ids: parts.ids,
      // The app logger already takes structured fields first, like the ToolLogger contract.
      logger: deps.logger,
      scheduler: createRealScheduler(),
      ...(deps.audit === undefined ? {} : { audit: deps.audit }),
      ...(deps.approvals === undefined
        ? {}
        : {
            approvals: deps.approvals.createGate({
              approvals: parts.repositories.approvals,
              catalog: deps.toolCatalog,
            }),
          }),
      ...(deps.maxToolResultChars === undefined ? {} : { maxResultChars: deps.maxToolResultChars }),
    },
    deps.approvals === undefined
      ? {}
      : { perCallGrantablePermissions: deps.approvals.perCallGrantable },
  );
}

/** No catalog, no selector. Registers `search_tools` into the catalog when other tools exist. */
function createSelector(
  deps: ChatServicesDeps,
  grantedPermissions: ReadonlySet<Permission>,
): ToolSelector | undefined {
  if (deps.toolCatalog === undefined) {
    return undefined;
  }
  return createToolDiscovery({
    registry: deps.toolCatalog,
    maxOffered: deps.maxOfferedTools ?? DEFAULT_MAX_OFFERED_TOOLS,
    grantedPermissions,
    ...(deps.isToolHealthy === undefined ? {} : { isHealthy: deps.isToolHealthy }),
  });
}

/** The tool fields of the chat service. Empty without a catalog, which keeps the P2 behaviour. */
function toolDeps(
  deps: ChatServicesDeps,
  toolExecutor: ToolExecutor | undefined,
  toolSelector: ToolSelector | undefined,
  grantedPermissions: ReadonlySet<Permission>,
): Pick<
  ChatServiceDeps,
  "toolCatalog" | "toolExecutor" | "toolSelector" | "grantedPermissions" | "runResultBudgetChars"
> {
  if (deps.toolCatalog === undefined || toolExecutor === undefined || toolSelector === undefined) {
    return {};
  }
  return {
    toolCatalog: deps.toolCatalog,
    toolExecutor,
    toolSelector,
    ...(deps.runResultBudgetChars === undefined
      ? {}
      : { runResultBudgetChars: deps.runResultBudgetChars }),
    grantedPermissions,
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
