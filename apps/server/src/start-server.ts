// Composition root: the only place that wires concrete implementations together.
import { basename } from "node:path";
import { createHash } from "node:crypto";
import { createRedactor } from "@anton/agent-runtime";
import type { AgentLimits, Redactor } from "@anton/agent-runtime";
import {
  createSqliteAuthStore,
  createSqliteChatRepositories,
  createSqliteMcpPinStore,
  createSqliteMemoryRepository,
} from "@anton/database";
import type {
  ApprovalRepository,
  McpPinStore,
  MemoryRepository,
  NoteIndexStore,
  Permission,
} from "@anton/domain";
import { createKeywordRetriever, createMemoryRecordService } from "@anton/memory";
import type { ModelProvider } from "@anton/model-providers";
import type { ApprovalService, PolicyEngine } from "@anton/policy";
import type { IntegrationLogger, ToolRegistry } from "@anton/tool-registry";
import { checkContextWindowFit, createChatServices } from "./application/index.js";
import type { ChatServices, RetrievalSettings, SystemPrompt } from "./application/index.js";
import { createAccessPolicy } from "./app/access-policy.js";
import { createSessionStreams } from "./auth/session-streams.js";
import { announceSetupToken } from "./auth/setup-token.js";
import { buildApp } from "./app/build-app.js";
import type { AgentConfig, AppConfig } from "./config/app-config.js";
import { createShutdownCloser } from "./database/create-shutdown-closer.js";
import {
  createEffectGuard,
  createScheduleService,
  createSqliteScheduleStore,
  PUSH_JOB_TYPE,
  type EventDefinition,
  type ReminderNotifier,
} from "@anton/jobs";
import { registerScheduleTools } from "./tools/schedule-tools.js";
import {
  wireHomeAssistantIntegration,
  HOME_ASSISTANT_EVENT_DEFINITIONS,
} from "./wire-home-assistant.js";
import { wireJobs, type JobsStack } from "./wire-jobs.js";
import { wireTasks } from "./wire-tasks.js";
import { wireSystemStatus, type SystemStack } from "./wire-system-status.js";
import { createProviderMetrics, type ProviderMetrics } from "./system/provider-metrics.js";
import { wireNotifications, type NotificationsStack } from "./wire-notifications.js";
import { wirePush } from "./wire-push.js";
import { TELEGRAM_DELIVER_JOB_TYPE } from "@anton/integration-telegram";
import { TELEGRAM_EVENT_DEFINITIONS, wireTelegram } from "./wire-telegram.js";
import type { TelegramStack } from "./wire-telegram.js";
import { startDatabase } from "./database/start-database.js";
import { createSystemClock } from "./clock/system-clock.js";
import { createVaultPolicy, parseRelativePath } from "@anton/integration-obsidian";
import { createAudit } from "./audit/create-audit.js";
import { startAuditRetentionJob } from "./audit/audit-retention-job.js";
import type { AuditRetentionJob } from "./audit/audit-retention-job.js";
import { createServerPolicy } from "./policy/create-policy.js";
import { createApprovalQueries } from "./approval/approval-queries.js";
import { createApprovalStack } from "./approval/approval-wiring.js";
import { createApprovalUseCases } from "./approval/decide-approval.js";
import type { ApprovalUseCases } from "./approval/decide-approval.js";
import { createMemoryService } from "./memory/index.js";
import type { MemoryService } from "./memory/index.js";
import { createIdGenerator } from "./ids/create-id-generator.js";
import { createSecretGuard } from "./memory/secret-guard.js";
import { registerMemoryTools } from "./tools/memory-tools.js";
import { registerVaultToolsAndGrants } from "./tools/obsidian-tools.js";
import { wireIntegrations } from "./wire-integrations.js";
import type { IntegrationsStack } from "./wire-integrations.js";
import { wireWebSearchIntegration } from "./wire-web-search.js";
import {
  createNativeIntegration,
  createObsidianIntegration,
} from "./integrations/builtin-integrations.js";
import { createServicesCloser } from "./lifecycle/create-services-closer.js";
import type { Closable } from "./lifecycle/graceful-shutdown.js";
import { createPinoLogger } from "./logging/create-logger.js";
import type { LoggerOptions } from "./logging/create-logger.js";
import type { Logger, LogSink } from "./logging/logger.js";
import { readPackageVersion } from "./read-package-version.js";
import { createSseServices } from "./sse/create-sse-services.js";

export interface StartServerOptions {
  readonly config: AppConfig;
  /** Undefined runs the server without a model: sends answer 503 `model_unavailable`. */
  readonly modelProvider: ModelProvider | undefined;
  readonly logger: Logger;
  /** The assistant behavior. The entry points pass it: this function reads no files. */
  readonly systemPrompt: SystemPrompt;
  /**
   * The model id recorded on every run. Only the entry that builds the real gateway provider sets
   * it (main.ts). The dev fake and any injected provider leave it out: the configured gateway model
   * must not be recorded for a provider that does not use it.
   */
  readonly modelId?: string | null;
  /**
   * The tools the model may use, built by `createNativeToolRegistry` in the entry points.
   * Omit it for no tools (tests).
   */
  readonly toolRegistry?: ToolRegistry;
  /** The built web UI directory. Production entry only: absent means API only (P10-01). */
  readonly webRoot?: string;
  /**
   * Where the one-time setup token line goes (`required` mode, no owner yet). Defaults to
   * stdout. It is not the logger: the token is a secret and is shown once, here only.
   */
  readonly showSetupToken?: (line: string) => void;
  /**
   * Hands the composition root a function that revokes the open approvals of one tool and returns
   * how many it revoked. Used when an MCP tool is redefined (ADR-0045). Called once, during start.
   */
  readonly onApprovalRevoker?: (revokeForTool: (toolId: string) => number) => void;
  /**
   * Hands the composition root the MCP pin store over the same database (P6-03, ADR-0046), the
   * same way `onApprovalRevoker` hands the revoker. Called once, during start.
   */
  readonly onMcpPinStore?: (store: McpPinStore) => void;
  /** Hands the composition root the integration registry (P6-04, ADR-0047). Called once, during start. */
  readonly onIntegrations?: (stack: IntegrationsStack) => void;
  /** The counters the provider's call hook feeds (P10-03). Without it the status shows none. */
  readonly providerMetrics?: ProviderMetrics;
  /** Only tests pass this: where the HTTP request logs go, instead of stdout. */
  readonly httpLogSink?: LogSink;
}

/** What closes a running server: the HTTP app, then the chat services, then the database. */
export type RunningServer = Closable;

/** The gateway key is masked wherever it shows up inside a logged string, such as an error message. */
export function loggerOptionsFor(config: AppConfig): LoggerOptions {
  const secretValues = [
    ...(config.gateway.provider === undefined ? [] : [config.gateway.apiKey]),
    ...(config.push.vapid === undefined ? [] : [config.push.vapid.privateKey]),
    // The same literals the request redactor masks (P10-03): logs must not be the weaker path.
    ...(config.webSearch.braveApiKey === undefined ? [] : [config.webSearch.braveApiKey]),
    ...config.context.redactionLiterals,
    ...(config.homeAssistant.token === undefined ? [] : [config.homeAssistant.token]),
    ...(config.telegram === undefined ? [] : [config.telegram.botToken]),
  ];
  return { level: config.logging.level, secretValues };
}

/** The loop gets the four run bounds only. The result caps belong to the tool pipeline. */
function toAgentLimits(agent: AgentConfig): AgentLimits {
  return {
    maxToolRounds: agent.maxToolRounds,
    maxToolExecutions: agent.maxToolExecutions,
    maxWallClockMs: agent.maxWallClockMs,
    maxTransientRetries: agent.maxTransientRetries,
  };
}

/**
 * Masks the gateway key and the configured literals in every request. The key goes into the
 * redactor closure only: it is never logged or put in an error. It is masked whenever it is
 * configured, also when an injected provider (the dev fake) runs, because it is harmless there.
 */
export function createConfiguredRedactor(config: AppConfig): Redactor {
  const gatewayKey = config.gateway.provider === undefined ? [] : [config.gateway.apiKey];
  const searchKey =
    config.webSearch.braveApiKey === undefined ? [] : [config.webSearch.braveApiKey];
  const pushKey = config.push.vapid === undefined ? [] : [config.push.vapid.privateKey];
  const homeKey = config.homeAssistant.token === undefined ? [] : [config.homeAssistant.token];
  // The Telegram token sits in every Bot API URL: it is masked wherever it could surface.
  const telegramKey = config.telegram === undefined ? [] : [config.telegram.botToken];
  return createRedactor({
    literals: [
      ...config.context.redactionLiterals,
      ...gatewayKey,
      ...searchKey,
      ...pushKey,
      ...homeKey,
      ...telegramKey,
    ],
  });
}

/** Counts only: the budgets are settings, not secrets. */
function warnWhenContextMayOverflow(config: AppConfig, logger: Logger): void {
  const check = checkContextWindowFit({
    budgetTokens: config.context.budgetTokens,
    runResultBudgetChars: config.agent.runResultBudgetChars,
  });
  if (check.fits) return;
  logger.warn(
    {
      budgetTokens: config.context.budgetTokens,
      runResultBudgetChars: config.agent.runResultBudgetChars,
      worstCaseTokens: check.worstCaseTokens,
      assumedWindowTokens: check.assumedWindowTokens,
    },
    "Context budget plus the run result budget may exceed the model window.",
  );
}

/**
 * Opens the database, builds the chat services and the HTTP app, and starts listening. If start-up
 * fails after the database opened, everything opened is released and the error is rethrown. The
 * caller installs the signal handlers around the returned server.
 */
export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const { config, modelProvider, logger } = options;
  warnWhenContextMayOverflow(config, logger);

  // Migrations run before listen, so a failure stops the server before it accepts a request.
  const { database, result: migration } = startDatabase({ path: config.database.path });
  logger.info(
    {
      databaseFile: basename(config.database.path),
      appliedMigrations: migration.applied.map((applied) => applied.version),
      backedUp: migration.backupPath !== undefined,
      backupFile: migration.backupPath === undefined ? undefined : basename(migration.backupPath),
    },
    "database ready",
  );

  // Read once, before anything else opens: an unusable policy file stops the start (fail closed).
  let policy: PolicyEngine;
  try {
    policy = createServerPolicy(config);
  } catch (error) {
    if (database.isOpen) database.close();
    throw error;
  }
  let services: ChatServices | undefined;
  let memoryService: MemoryService | undefined;
  let approvalUseCases: ApprovalUseCases | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  let auditJob: AuditRetentionJob | undefined;
  let jobsStack: JobsStack | undefined;
  let notifications: NotificationsStack | undefined;
  let systemStack: SystemStack | undefined;
  let telegram: TelegramStack | undefined;
  try {
    // After the migrations, so the index tables exist. Undefined without a usable vault. Before the
    // chat services: the vault tools must be in the registry when discovery inspects it (ADR-0032).
    memoryService = await createMemoryService({
      obsidian: config.obsidian,
      database,
      clock: createSystemClock(),
      logger,
    });
    // Read-only and low risk. Until per-run grants (P5) the server grants exactly this, and only
    // when the vault tools exist.
    const integrationLogger: IntegrationLogger = {
      warn: (fields, message) => {
        logger.warn(fields, message);
      },
    };
    const vaultGrants = registerVaultToolsAndGrants(options.toolRegistry, memoryService);
    const webSearch = wireWebSearchIntegration(
      options.toolRegistry,
      config,
      logger,
      createSystemClock(),
      integrationLogger,
    );
    const webGrants = webSearch.granted;
    // Memory records live in SQLite, so they need no vault (ADR-0034).
    const clock = createSystemClock();
    const ids = createIdGenerator();
    // One audit log over this database (ADR-0041). Every repository handle below writes through
    // it, so an approval change and its audit row are one transaction.
    const audit = createAudit({ database, clock, ids, logger });
    // Notifications (P7-05, ADR-0054) before the chat services, which tell them of approvals.
    const push = wirePush({ database, clock, ids, logger, config: config.push });
    // Telegram (P7-07, ADR-0057): exists only with a token and both allowlists.
    const telegramStack = wireTelegram({
      database,
      clock,
      logger,
      audit,
      config: config.telegram,
      redact: createConfiguredRedactor(config),
      integrationLogger,
    });
    telegram = telegramStack;
    notifications = wireNotifications({
      database,
      clock,
      ids,
      logger,
      config: config.notifications,
      extraChannels: [
        ...(push.channel === undefined ? [] : [push.channel]),
        ...(telegramStack.channel === undefined ? [] : [telegramStack.channel]),
      ],
    });
    const notificationStack = notifications;
    // After the notification service (rules notify through it) and before the grants are read.
    // The jobs stack is built later: events reach it through a late-bound reference (ADR-0058).
    const homeAssistant = await wireHomeAssistantIntegration({
      registry: options.toolRegistry,
      config,
      logger,
      clock,
      integrationLogger,
      dispatcher: () => jobsStack?.events,
      notifications: notificationStack.service,
    });
    const memoryRepository = createSqliteMemoryRepository(database, {
      clock,
      ids,
      hashContent: (text) => createHash("sha256").update(text).digest("hex"),
    });
    const memoryRecords = createMemoryRecordService({
      repository: memoryRepository,
      looksLikeSecret: createSecretGuard(createConfiguredRedactor(config)),
      deniedTopics: new Set(config.memory.deniedTopics),
    });
    const memoryGrants = registerMemoryTools(options.toolRegistry, {
      memory: memoryRecords,
      repositories: createSqliteChatRepositories(database, { clock, ids, audit }),
      rememberEnabled: config.memory.rememberEnabled,
    });
    // Schedules need only the database, so their tools are registered here, before the chat
    // services read the registry. Creating one still needs an approval (ADR-0053).
    const scheduleStore = createSqliteScheduleStore(database, { clock, ids });
    const scheduleService = createScheduleService({ store: scheduleStore, clock });
    registerScheduleTools(options.toolRegistry, scheduleService);
    const grantedPermissions: ReadonlySet<Permission> = lockedUnion(
      vaultGrants,
      memoryGrants,
      webGrants,
      homeAssistant.granted,
    );
    // The approval service shares the clock and ids of the repositories (ADR-0038, ADR-0039).
    const approvalRepositories = createSqliteChatRepositories(database, { clock, ids, audit });
    const approvalStack =
      options.toolRegistry === undefined
        ? undefined
        : createApprovalStack({
            approvals: approvalRepositories.approvals,
            registry: options.toolRegistry,
            clock,
            ids,
            redact: createConfiguredRedactor(config),
          });
    const approvalService = approvalStack?.service;
    const revokeApprovalsForTool =
      approvalStack === undefined
        ? undefined
        : createToolApprovalRevoker(approvalRepositories.approvals, approvalStack.service);
    if (revokeApprovalsForTool !== undefined) options.onApprovalRevoker?.(revokeApprovalsForTool);
    options.onMcpPinStore?.(createSqliteMcpPinStore(database));
    const integrations =
      options.toolRegistry === undefined
        ? undefined
        : wireIntegrations({
            database,
            clock,
            audit,
            toolRegistry: options.toolRegistry,
            obsidianState: () => memoryService?.status().watcher,
            integrationLogger,
            ...(revokeApprovalsForTool === undefined ? {} : { revokeApprovalsForTool }),
            // Native, Obsidian and web search as integrations (P7-06, ADR-0056): they own the
            // start and stop of what they run and report health. The tools are already registered.
            integrations: [
              createNativeIntegration({
                clock,
                registry: options.toolRegistry,
              }),
              ...(memoryService === undefined
                ? []
                : [
                    createObsidianIntegration({
                      clock,
                      memory: memoryService,
                      watch: config.obsidian.watch,
                      logger: integrationLogger,
                    }),
                  ]),
              ...(webSearch.integration === undefined ? [] : [webSearch.integration]),
              ...(homeAssistant.integration === undefined ? [] : [homeAssistant.integration]),
              ...(telegramStack.integration === undefined ? [] : [telegramStack.integration]),
            ],
          });
    if (integrations !== undefined) options.onIntegrations?.(integrations);
    const retrieval = createRetrievalSettings(config, {
      memoryService,
      memoryRepository,
    });
    // Reconciles interrupted runs here, before the server listens.
    services = createChatServices({
      database,
      provider: modelProvider,
      logger,
      systemPrompt: options.systemPrompt,
      modelId: options.modelId ?? null,
      clock,
      ids,
      audit,
      onApprovalRequired: (info) => {
        notificationStack.service.notifyApprovalNeeded(info);
        // Ids only. A throw is contained inside (the chat service also contains it).
        telegramStack.onApprovalRequired(info.approvalId);
      },
      contextBudgetTokens: config.context.budgetTokens,
      redactor: createConfiguredRedactor(config),
      grantedPermissions,
      policy,
      ...(approvalStack === undefined ? {} : { approvals: approvalStack.wiring }),
      ...(retrieval === undefined ? {} : { retrieval }),
      ...(integrations === undefined
        ? {}
        : { isToolHealthy: (tool) => integrations.registry.isToolHealthy(tool) }),
      // The run bounds apply with or without tools, so they are never conditional.
      agentLimits: toAgentLimits(config.agent),
      ...(options.toolRegistry === undefined
        ? {}
        : {
            toolCatalog: options.toolRegistry,
            maxOfferedTools: config.agent.maxOfferedTools,
            maxToolResultChars: config.agent.maxToolResultChars,
            runResultBudgetChars: config.agent.runResultBudgetChars,
          }),
    });
    approvalUseCases =
      approvalService === undefined || services.chat === undefined
        ? undefined
        : createApprovalUseCases({
            service: approvalService,
            approvals: services.repositories.approvals,
            runs: services.repositories.runs,
            bus: services.bus,
            chat: services.chat,
            logger,
          });
    const approvalApi =
      approvalUseCases === undefined || options.toolRegistry === undefined
        ? undefined
        : {
            useCases: approvalUseCases,
            approvals: services.repositories.approvals,
            clock,
            queries: createApprovalQueries({
              approvals: services.repositories.approvals,
              runs: services.repositories.runs,
              messages: services.repositories.messages,
              catalog: options.toolRegistry,
              redact: createConfiguredRedactor(config),
              clock,
            }),
          };
    // Authentication (P5-06, ADR-0042). The store audits through the same log, fail closed.
    const authStore = createSqliteAuthStore(database, { clock, ids, audit });
    const access = createAccessPolicy({
      port: config.server.port,
      extraOrigins: config.allowedOrigins,
      trustOriginHosts: config.auth.trustOriginHosts,
    });
    if (config.auth.mode === "required") {
      authStore.pruneEnded();
      announceSetupToken({
        store: authStore,
        clock,
        show: options.showSetupToken ?? ((line) => process.stdout.write(`${line}\n`)),
      });
    }
    // One registry for both stream kinds: the cap counts every open event stream.
    const sse = createSseServices({ logger });
    systemStack = wireSystemStatus({
      database,
      clock,
      logger,
      config,
      version: readPackageVersion(),
      startedAtMs: clock.now().getTime(),
      providerMetrics: options.providerMetrics ?? createProviderMetrics({ now: () => clock.now() }),
      providerConfigured: modelProvider !== undefined,
      worker: () => jobsStack?.worker,
      integrationStatuses: () => integrations?.registry.list().map((item) => item.status) ?? [],
      notifications: notificationStack.service,
    });
    const app = buildApp({
      loggerInstance: createPinoLogger(loggerOptionsFor(config), options.httpLogSink),
      systemApi: systemStack.api,
      version: readPackageVersion(),
      now: () => Date.now(),
      access,
      auth: {
        mode: config.auth.mode,
        // Secure cookies need https (a remote bind, or a TLS proxy in front: ANTON_COOKIE_SECURE).
        secureCookies: config.auth.cookieSecure,
        store: authStore,
        clock,
        access,
        streams: createSessionStreams(),
      },
      ...(options.webRoot === undefined ? {} : { webRoot: options.webRoot }),
      memory: { service: memoryService },
      memoryRecords,
      auditApi: { audit },
      notificationApi: {
        service: notificationStack.service,
        inApp: notificationStack.inApp,
        sse,
      },
      pushApi: push.api,
      ...(approvalApi === undefined ? {} : { approvalApi }),
      ...(integrations === undefined
        ? {}
        : { integrationApi: { integrations: integrations.registry } }),
      chatApi: {
        chat: services.chat,
        repositories: services.repositories,
        bus: services.bus,
        redactor: createConfiguredRedactor(config),
        sse,
      },
    });
    const chatServices = services;
    // Overdue approvals expire at startup, so a run waiting on one continues with "expired".
    // Never aborts the start: the sweep logs its own failures.
    try {
      approvalUseCases?.sweepExpiredApprovals();
    } catch (error) {
      logger.error(
        { errorClass: error instanceof Error ? error.name : "unknown" },
        "approval sweep failed",
      );
    }
    sweepTimer = approvalUseCases === undefined ? undefined : startSweep(approvalUseCases);
    // Prunes at start and daily. Never throws and never aborts the start.
    auditJob = startAuditRetentionJob({
      retention: audit,
      retentionDays: config.audit.retentionDays,
      clock,
      logger,
    });
    const retentionJob = auditJob;
    jobsStack = wireJobs({
      database,
      clock,
      ids,
      logger,
      schedules: {
        store: scheduleStore,
        service: scheduleService,
        // Ids only: the reminder's own text is private and is never passed on (ADR-0054).
        notifier: createReminderNotifier(notificationStack.service),
      },
      onDeadLetter: createDeadLetterNotifier(notificationStack.service),
      // Every integration that reacts to external events declares its types here.
      eventDefinitions: EXTERNAL_EVENT_DEFINITIONS,
    });
    const jobs = jobsStack;
    push.attach(jobs);
    wireTasks(app, { jobs, schedules: scheduleService, audit, clock });
    telegramStack.attach({
      chat: services.chat,
      repositories: services.repositories,
      bus: services.bus,
      approvals: approvalApi?.queries,
      approvalUseCases,
      queue: jobs.queue,
      handlers: jobs.handlers,
      events: jobs.events,
      guard: createEffectGuard(database, { clock }),
      toolName: (toolId) => options.toolRegistry?.get(toolId)?.name,
    });
    const watchedMemory = memoryService;
    const watchedDisk = systemStack.diskWatch;
    // The watcher stops before the chat services and the database, and one failing step never
    // skips the next.
    const server = createShutdownCloser(
      createServicesCloser(app, {
        shutdown: () =>
          runAll([
            () => {
              if (sweepTimer !== undefined) clearInterval(sweepTimer);
            },
            () => {
              retentionJob.stop();
            },
            () => {
              watchedDisk.stop();
            },
            // The bot goes quiet first: no new update starts work while the queue drains.
            () => telegramStack.integration?.stop(),
            () => jobs.stop(),
            () => {
              notificationStack.stop();
            },
            () => watchedMemory?.close(),
            () => chatServices.shutdown(),
          ]),
      }),
      database,
    );

    await app.listen({ host: config.server.host, port: config.server.port });
    // Catch-up scan and watcher. Never rejects, and a failure only degrades the status.
    // Through the integrations when they exist: a vault the user switched off stays stopped.
    if (integrations === undefined) await memoryService?.start();
    else await integrations.registry.startEnabled();
    return server;
  } catch (error) {
    // Start-up failed after the database opened: release everything, each step on its own.
    await runAll([
      () => {
        if (sweepTimer !== undefined) clearInterval(sweepTimer);
      },
      () => auditJob?.stop(),
      () => systemStack?.diskWatch.stop(),
      () => telegram?.integration?.stop(),
      () => jobsStack?.stop(),
      () => notifications?.stop(),
      () => memoryService?.close(),
      () => services?.shutdown(),
      () => {
        if (database.isOpen) database.close();
      },
    ]).catch(() => undefined);
    throw error;
  }
}

/**
 * Every integration that reacts to external events declares its types here, and the dispatcher
 * refuses an event type that is not in this list. One list, so a merge that drops one set is a
 * failing test and not a silently dead integration.
 */
export const EXTERNAL_EVENT_DEFINITIONS: readonly EventDefinition[] = [
  ...HOME_ASSISTANT_EVENT_DEFINITIONS,
  ...TELEGRAM_EVENT_DEFINITIONS,
];

/**
 * Dead-lettered jobs raise a job_failed notification, except a failed push: that notification
 * would be pushed too, and a failing push service would loop. The failure is still in the log.
 */
export function createDeadLetterNotifier(
  service: Pick<NotificationsStack["service"], "notifyJobFailed">,
): (notice: { jobId: string; type: string; attempts: number }) => void {
  return (notice) => {
    // A failing delivery channel must not notify through itself (a blocked bot would loop).
    if (notice.type === PUSH_JOB_TYPE || notice.type === TELEGRAM_DELIVER_JOB_TYPE) return;
    service.notifyJobFailed({ jobId: notice.jobId, type: notice.type, attempts: notice.attempts });
  };
}

/** The reminder port over the notification service: it receives the schedule id and nothing else. */
export function createReminderNotifier(
  service: Pick<NotificationsStack["service"], "notifyReminder">,
): ReminderNotifier {
  return {
    notify: (reminder) => {
      service.notifyReminder(reminder.scheduleId);
      return Promise.resolve();
    },
  };
}

/** Revokes every open (pending or approved) approval of one tool. A revoked one cannot be consumed. */
function createToolApprovalRevoker(
  approvals: Pick<ApprovalRepository, "listOpenByTool">,
  service: Pick<ApprovalService, "revoke">,
): (toolId: string) => number {
  return (toolId) => {
    let revoked = 0;
    for (const row of approvals.listOpenByTool(toolId)) {
      if (service.revoke(row.id).outcome === "decided") revoked += 1;
    }
    return revoked;
  };
}

const APPROVAL_SWEEP_INTERVAL_MS = 30_000;

/** Expires overdue approvals on a timer. Unref'd, so it never keeps the process alive. */
function startSweep(useCases: ApprovalUseCases): NodeJS.Timeout {
  const timer = setInterval(() => {
    // Nothing may escape a timer callback: an uncaught throw would take the server down.
    try {
      useCases.sweepExpiredApprovals();
    } catch {
      // The sweep logs its own failures; this guard only keeps the process alive.
    }
  }, APPROVAL_SWEEP_INTERVAL_MS);
  timer.unref();
  return timer;
}

/**
 * Retrieval into context (ADR-0035). The keyword retriever reads the note index (when a vault is
 * open) and the confirmed-memory index. The default, when `ANTON_RETRIEVAL_ENABLED` is not set, is
 * "a vault is open or a confirmed memory exists", read per run so a first confirmed memory
 * switches it on without a restart.
 */
function createRetrievalSettings(
  config: AppConfig,
  parts: {
    readonly memoryService: MemoryService | undefined;
    readonly memoryRepository: Pick<MemoryRepository, "searchAny" | "hasConfirmed">;
  },
): RetrievalSettings | undefined {
  const { memoryService, memoryRepository } = parts;
  if (config.retrieval.enabled === false) return undefined;
  return {
    retriever: createKeywordRetriever({
      notes: gatedNoteIndex(memoryService),
      memories: memoryRepository,
      isPathReadable: createReadableCheck(config),
    }),
    isEnabledByDefault: () =>
      config.retrieval.enabled ??
      (memoryService?.isActive() === true || memoryRepository.hasConfirmed()),
    budgetShare: config.retrieval.budgetSharePercent / PERCENT,
    maxItems: config.retrieval.maxItems,
  };
}

const PERCENT = 100;

/**
 * The note index for retrieval, empty while the Obsidian integration is off (P7-06, ADR-0056).
 * Confirmed memories are not the vault and are not affected.
 */
export function gatedNoteIndex(
  memory: Pick<MemoryService, "noteIndex" | "isActive"> | undefined,
): Pick<NoteIndexStore, "searchPassages"> | undefined {
  if (memory === undefined) return undefined;
  return {
    searchPassages: (...args) =>
      memory.isActive() ? memory.noteIndex.searchPassages(...args) : [],
  };
}

/** The vault policy again at query time (folded like the vault does). A path that cannot be parsed is not readable. */
function createReadableCheck(config: AppConfig): (path: string) => boolean {
  const policy = createVaultPolicy(config.obsidian.excludedFolders);
  return (path) => {
    try {
      return policy.canRead(parseRelativePath(path));
    } catch {
      return false;
    }
  };
}

/** A copy that cannot be changed afterwards (a frozen Set still accepts `add`, so its mutators throw). */
function lockedUnion(...sets: readonly ReadonlySet<Permission>[]): ReadonlySet<Permission> {
  const copy = new Set(sets.flatMap((set) => [...set]));
  const refuse = (): never => {
    throw new TypeError("The granted permissions cannot be changed.");
  };
  Object.defineProperties(copy, {
    add: { value: refuse },
    delete: { value: refuse },
    clear: { value: refuse },
  });
  return Object.freeze(copy);
}

/** Runs every step even when one throws or rejects, then rethrows the first failure. */
export async function runAll(steps: readonly (() => unknown)[]): Promise<void> {
  let failure: unknown;
  let failed = false;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      if (!failed) {
        failed = true;
        failure = error;
      }
    }
  }
  if (failed) throw failure;
}
