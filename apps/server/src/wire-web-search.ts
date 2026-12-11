import type { Clock, Permission } from "@anton/domain";
import type { Integration, IntegrationLogger, ToolRegistry } from "@anton/tool-registry";
import type { AppConfig } from "./config/app-config.js";
import { createWebSearchIntegration } from "./integrations/builtin-integrations.js";
import type { Logger } from "./logging/logger.js";

const EMPTY: ReadonlySet<Permission> = new Set();
const BROWSER_READ: ReadonlySet<Permission> = new Set<Permission>(["browser.read"]);

export interface WebSearchWiring {
  /** Present only with a key and a registry: the integration that owns `web.search` (P7-06). */
  readonly integration: Integration | undefined;
  readonly granted: ReadonlySet<Permission>;
}

/**
 * Registers `web.search` only when a Brave key is configured and returns the permissions runs are
 * granted for it (`browser.read` then, nothing otherwise) and the integration that owns the tool.
 * The tool is read-only and low risk and is registered through the integration, so its health
 * follows the real calls (ADR-0056).
 */
export function wireWebSearchIntegration(
  registry: ToolRegistry | undefined,
  config: AppConfig,
  logger: Pick<Logger, "info">,
  clock: Clock,
  integrationLogger?: IntegrationLogger,
): WebSearchWiring {
  const apiKey = config.webSearch.braveApiKey;
  if (registry === undefined) {
    logger.info({ enabled: false }, "web search disabled: no tool registry");
    return { integration: undefined, granted: EMPTY };
  }
  if (apiKey === undefined) {
    logger.info({ enabled: false }, "web search disabled: no BRAVE_SEARCH_API_KEY");
    return { integration: undefined, granted: EMPTY };
  }
  const integration = createWebSearchIntegration({
    apiKey,
    clock,
    ...(integrationLogger === undefined ? {} : { logger: integrationLogger }),
  });
  integration.tools.register(registry);
  return { integration, granted: BROWSER_READ };
}
