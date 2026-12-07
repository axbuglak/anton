// DEV ONLY entry point (`pnpm dev:fake`): the real server wiring with a scripted fake model, so
// the chat API can be tried with curl and no gateway credentials. Excluded from the build and,
// like other entry points, not unit tested: the logic lives in prepare-dev-env and startServer.
import { loadSystemPrompt } from "../application/index.js";
import { loadConfig } from "../config/load-config.js";
import { installShutdownHandlers } from "../lifecycle/graceful-shutdown.js";
import { createLogger } from "../logging/create-logger.js";
import { loggerOptionsFor, startServer } from "../start-server.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { DEV_BANNER, prepareDevEnv } from "./prepare-dev-env.js";
import { createScriptedFakeProvider } from "./scripted-fake-provider.js";

const EXIT_CODE_FAILURE = 1;

async function main(): Promise<void> {
  const config = loadConfig(prepareDevEnv(process.env));
  const logger = createLogger(loggerOptionsFor(config));
  logger.warn({}, DEV_BANNER);

  // The same registry as production plus system.echo (dev entry only):
  // `/echo <text>` and `/loop` in a message use system.echo.
  const toolRegistry = createNativeToolRegistry(config.environment, { includeDevTools: true });

  const server = await startServer({
    config,
    modelProvider: createScriptedFakeProvider(),
    logger,
    // The real prompt file, so the dev flow sends what production sends.
    systemPrompt: loadSystemPrompt(),
    toolRegistry,
  });
  installShutdownHandlers({
    server,
    logger,
    signals: process,
    exit: (code) => process.exit(code),
  });
}

main().catch((error: unknown) => {
  // Config and database errors carry fixed text without values, like in main.ts.
  console.error(error instanceof Error ? error.message : "Failed to start the fake model server.");
  process.exit(EXIT_CODE_FAILURE);
});
