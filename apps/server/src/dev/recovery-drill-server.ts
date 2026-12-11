// DEV ONLY entry for the restart recovery drill (`pnpm recovery:drill`, P10-03): the real server
// wiring with a scripted model, on a database path the drill passes in. Refuses production, like
// `pnpm dev:fake`. Excluded from the build and not unit tested: the logic is in drill-provider.
import { loadSystemPrompt } from "../application/index.js";
import { loadConfig } from "../config/load-config.js";
import { installShutdownHandlers } from "../lifecycle/graceful-shutdown.js";
import { createLogger } from "../logging/create-logger.js";
import { loggerOptionsFor, startServer } from "../start-server.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { createDrillProvider } from "./drill-provider.js";
import { DevOnlyError } from "./prepare-dev-env.js";

const EXIT_CODE_FAILURE = 1;

async function main(): Promise<void> {
  if (process.env["NODE_ENV"] === "production") throw new DevOnlyError();
  // The drill always names its own temp database: never fall back to a default path.
  if (!process.env["ANTON_DATABASE_PATH"]) throw new Error("ANTON_DATABASE_PATH is required.");
  const config = loadConfig(process.env);
  const logger = createLogger(loggerOptionsFor(config));
  const server = await startServer({
    config,
    modelProvider: createDrillProvider(),
    logger,
    systemPrompt: loadSystemPrompt(),
    toolRegistry: createNativeToolRegistry(config.environment),
  });
  installShutdownHandlers({
    server,
    logger,
    signals: process,
    exit: (code) => process.exit(code),
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : "Failed to start the drill server.");
  process.exit(EXIT_CODE_FAILURE);
});
