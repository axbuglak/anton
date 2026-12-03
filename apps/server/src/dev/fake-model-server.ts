// DEV ONLY entry point (`pnpm dev:fake`): the real server wiring with a scripted fake model, so
// the chat API can be tried with curl and no gateway credentials. Excluded from the build and,
// like other entry points, not unit tested: the logic lives in prepare-dev-env and startServer.
import { createToolRegistry } from "@anton/tool-registry";
import { loadSystemPrompt } from "../application/index.js";
import { loadConfig } from "../config/load-config.js";
import { installShutdownHandlers } from "../lifecycle/graceful-shutdown.js";
import { createLogger } from "../logging/create-logger.js";
import { loggerOptionsFor, startServer } from "../start-server.js";
import { createDevEchoTool } from "./dev-echo-tool.js";
import { DEV_BANNER, prepareDevEnv } from "./prepare-dev-env.js";
import { createScriptedFakeProvider } from "./scripted-fake-provider.js";

const EXIT_CODE_FAILURE = 1;

async function main(): Promise<void> {
  const config = loadConfig(prepareDevEnv(process.env));
  const logger = createLogger(loggerOptionsFor(config));
  logger.warn({}, DEV_BANNER);

  // The only registry with a tool in it: `/echo <text>` and `/loop` in a message use dev.echo.
  const toolRegistry = createToolRegistry();
  toolRegistry.register(createDevEchoTool());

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
