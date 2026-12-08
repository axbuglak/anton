// Composition root: the only place that wires concrete implementations together.
import { basename } from "node:path";
import { createRedactor } from "@anton/agent-runtime";
import type { AgentLimits, Redactor } from "@anton/agent-runtime";
import type { ModelProvider } from "@anton/model-providers";
import type { ToolRegistry } from "@anton/tool-registry";
import { checkContextWindowFit, createChatServices } from "./application/index.js";
import type { ChatServices, SystemPrompt } from "./application/index.js";
import { createAccessPolicy } from "./app/access-policy.js";
import { buildApp } from "./app/build-app.js";
import type { AgentConfig, AppConfig } from "./config/app-config.js";
import { createShutdownCloser } from "./database/create-shutdown-closer.js";
import { startDatabase } from "./database/start-database.js";
import { createSystemClock } from "./clock/system-clock.js";
import { createMemoryService } from "./memory/index.js";
import { createServicesCloser } from "./lifecycle/create-services-closer.js";
import type { Closable } from "./lifecycle/graceful-shutdown.js";
import { createPinoLogger } from "./logging/create-logger.js";
import type { LoggerOptions } from "./logging/create-logger.js";
import type { Logger } from "./logging/logger.js";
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
}

/** What closes a running server: the HTTP app, then the chat services, then the database. */
export type RunningServer = Closable;

/** The gateway key is masked wherever it shows up inside a logged string, such as an error message. */
export function loggerOptionsFor(config: AppConfig): LoggerOptions {
  const secretValues = config.gateway.provider === undefined ? [] : [config.gateway.apiKey];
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
  return createRedactor({ literals: [...config.context.redactionLiterals, ...gatewayKey] });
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

  let services: ChatServices | undefined;
  try {
    // Reconciles interrupted runs here, before the server listens.
    services = createChatServices({
      database,
      provider: modelProvider,
      logger,
      systemPrompt: options.systemPrompt,
      modelId: options.modelId ?? null,
      contextBudgetTokens: config.context.budgetTokens,
      redactor: createConfiguredRedactor(config),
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
    // After the migrations, so the index tables exist. Undefined without a usable vault.
    const memoryService = await createMemoryService({
      obsidian: config.obsidian,
      database,
      clock: createSystemClock(),
      logger,
    });
    const app = buildApp({
      loggerInstance: createPinoLogger(loggerOptionsFor(config)),
      version: readPackageVersion(),
      now: () => Date.now(),
      access: createAccessPolicy({
        port: config.server.port,
        extraOrigins: config.allowedOrigins,
      }),
      memory: { service: memoryService },
      chatApi: {
        chat: services.chat,
        repositories: services.repositories,
        bus: services.bus,
        redactor: createConfiguredRedactor(config),
        sse: createSseServices({ logger }),
      },
    });
    const server = createShutdownCloser(createServicesCloser(app, services), database);

    await app.listen({ host: config.server.host, port: config.server.port });
    return server;
  } catch (error) {
    // Start-up failed after the database opened: release it so the SQLite file is not left locked.
    try {
      await services?.shutdown();
    } finally {
      if (database.isOpen) {
        database.close();
      }
    }
    throw error;
  }
}
