import { createBraveSearchProvider } from "@anton/integration-web-search";
import type { Permission } from "@anton/domain";
import type { ToolRegistry } from "@anton/tool-registry";
import type { AppConfig } from "./config/app-config.js";
import type { Logger } from "./logging/logger.js";
import { createWebSearchTool } from "./tools/web-search.js";

const EMPTY: ReadonlySet<Permission> = new Set();
const BROWSER_READ: ReadonlySet<Permission> = new Set<Permission>(["browser.read"]);

/**
 * Registers `web.search` only when a Brave key is configured and returns the permissions runs are
 * granted for it (`browser.read` then, nothing otherwise). The tool is read-only and low risk.
 */
export function wireWebSearch(
  registry: ToolRegistry | undefined,
  config: AppConfig,
  logger: Pick<Logger, "info">,
): ReadonlySet<Permission> {
  const apiKey = config.webSearch.braveApiKey;
  if (registry === undefined) {
    logger.info({ enabled: false }, "web search disabled: no tool registry");
    return EMPTY;
  }
  if (apiKey === undefined) {
    logger.info({ enabled: false }, "web search disabled: no BRAVE_SEARCH_API_KEY");
    return EMPTY;
  }
  registry.register(createWebSearchTool({ provider: createBraveSearchProvider({ apiKey }) }));
  return BROWSER_READ;
}
