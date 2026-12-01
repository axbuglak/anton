// Composition root: the only place that wires concrete implementations together.
import { buildApp } from "./app/build-app.js";
import { ConfigError } from "./config/config-error.js";
import { loadConfig } from "./config/load-config.js";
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

  // Nothing consumes the provider yet (P1-07 and Phase 2 will).
  const modelProvider = createModelProvider(config.gateway, {
    onCall: createProviderCallLogger(logger),
  });
  if (config.gateway.provider !== undefined) {
    logger.info(
      { providerId: modelProvider?.id, model: config.gateway.model },
      "model provider ready",
    );
  }

  const app = buildApp({
    loggerInstance: createPinoLogger(loggerOptions),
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
