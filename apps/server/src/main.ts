// Composition root: the only place that wires concrete implementations together.
import { basename } from "node:path";
import { DatabaseError } from "@anton/database";
import { createChatServices } from "./application/index.js";
import type { ChatServices } from "./application/index.js";
import { buildApp } from "./app/build-app.js";
import { ConfigError } from "./config/config-error.js";
import { loadConfig } from "./config/load-config.js";
import { createShutdownCloser } from "./database/create-shutdown-closer.js";
import { startDatabase } from "./database/start-database.js";
import { createServicesCloser } from "./lifecycle/create-services-closer.js";
import { installShutdownHandlers } from "./lifecycle/graceful-shutdown.js";
import { createLogger, createPinoLogger } from "./logging/create-logger.js";
import { createModelProvider } from "./providers/create-model-provider.js";
import { createProviderCallLogger } from "./providers/log-provider-call.js";
import { readPackageVersion } from "./read-package-version.js";

const EXIT_CODE_INVALID_CONFIG = 1;
const EXIT_CODE_STARTUP_FAILURE = 1;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  // The gateway key is masked wherever it shows up inside a logged string, such as an error message.
  const secretValues = config.gateway.provider === undefined ? [] : [config.gateway.apiKey];
  const loggerOptions = { level: config.logging.level, secretValues };
  const logger = createLogger(loggerOptions);

  // Only the chat services consume the provider. Without a gateway they build no chat service.
  const modelProvider = createModelProvider(config.gateway, {
    onCall: createProviderCallLogger(logger),
  });
  if (config.gateway.provider !== undefined) {
    logger.info(
      { providerId: modelProvider?.id, model: config.gateway.model },
      "model provider ready",
    );
  }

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
    // Recovers interrupted messages here, before the server listens.
    services = createChatServices({ database, provider: modelProvider, logger });
    // P2-05 passes `services` to buildApp, which registers the chat routes.
    const app = buildApp({
      loggerInstance: createPinoLogger(loggerOptions),
      version: readPackageVersion(),
      now: () => Date.now(),
    });
    installShutdownHandlers({
      server: createShutdownCloser(createServicesCloser(app, services), database),
      logger,
      signals: process,
      exit: (code) => process.exit(code),
    });

    await app.listen({ host: config.server.host, port: config.server.port });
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

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    // The message lists variable names and problems only, never values.
    console.error(error.message);
    process.exit(EXIT_CODE_INVALID_CONFIG);
  }
  if (error instanceof DatabaseError) {
    // Database error messages are fixed text plus a migration version or name, never SQL or rows.
    console.error(`Database startup failed (${error.code}): ${error.message}`);
    process.exit(EXIT_CODE_STARTUP_FAILURE);
  }
  console.error("Failed to start the server:", error instanceof Error ? error.message : error);
  process.exit(EXIT_CODE_STARTUP_FAILURE);
});
