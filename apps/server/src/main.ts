// Composition root: the only place that wires concrete implementations together.
import { buildApp } from "./app/build-app.js";
import { ConfigError } from "./config/config-error.js";
import { loadConfig } from "./config/load-config.js";
import { installShutdownHandlers } from "./lifecycle/graceful-shutdown.js";
import { createLogger, createPinoLogger } from "./logging/create-logger.js";
import { readPackageVersion } from "./read-package-version.js";

const EXIT_CODE_INVALID_CONFIG = 1;
const EXIT_CODE_STARTUP_FAILURE = 1;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config.logging);

  const app = buildApp({
    loggerInstance: createPinoLogger(config.logging),
    version: readPackageVersion(),
    now: () => Date.now(),
  });
  installShutdownHandlers({
    server: app,
    logger,
    signals: process,
    exit: (code) => process.exit(code),
  });

  await app.listen({ host: config.server.host, port: config.server.port });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    // The message lists variable names and problems only, never values.
    console.error(error.message);
    process.exit(EXIT_CODE_INVALID_CONFIG);
  }
  console.error("Failed to start the server:", error instanceof Error ? error.message : error);
  process.exit(EXIT_CODE_STARTUP_FAILURE);
});
