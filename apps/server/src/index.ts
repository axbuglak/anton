// Interim entry point. P0-03 renames it to main.ts and adds the HTTP server.
import { ConfigError } from "./config/config-error.js";
import { loadConfig } from "./config/load-config.js";
import { createLogger } from "./logging/create-logger.js";

const EXIT_CODE_INVALID_CONFIG = 1;

function main(): void {
  const config = loadConfig(process.env);
  const logger = createLogger(config.logging);
  logger.info({ host: config.server.host, port: config.server.port }, "configuration loaded");
}

try {
  main();
} catch (error) {
  if (error instanceof ConfigError) {
    // The message lists variable names and problems only, never values.
    console.error(error.message);
    process.exit(EXIT_CODE_INVALID_CONFIG);
  }
  throw error;
}
