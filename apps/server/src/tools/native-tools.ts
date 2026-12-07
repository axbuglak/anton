import { createToolRegistry } from "@anton/tool-registry";
import type { ToolRegistry } from "@anton/tool-registry";
import type { Environment } from "../config/app-config.js";
import { createGetTimeTool } from "./get-time.js";
import { createSystemEchoTool } from "./system-echo.js";

export interface NativeToolOptions {
  /**
   * Adds the dev-only tools. Fail closed: only the dev entry (`pnpm dev:fake`) sets it, `main.ts`
   * never does, and it is ignored outside the development and test environments.
   */
  readonly includeDevTools?: boolean;
}

const DEV_ENVIRONMENTS: readonly Environment[] = ["development", "test"];

/**
 * The native tools of the server. `search_tools` is not listed here: chat services register it
 * when the registry holds another tool, and it is always offered (ADR-0025).
 */
export function createNativeToolRegistry(
  environment: Environment,
  options: NativeToolOptions = {},
): ToolRegistry {
  const registry = createToolRegistry();
  registry.register(createGetTimeTool());
  if (options.includeDevTools === true && DEV_ENVIRONMENTS.includes(environment)) {
    registry.register(createSystemEchoTool());
  }
  return registry;
}
