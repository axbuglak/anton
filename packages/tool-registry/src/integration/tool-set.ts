import type { ToolRegistry } from "../tool-catalog.js";
import type { DefinedTool } from "../tool-implementation.js";
import type { IntegrationTools } from "./integration.js";

/**
 * A fixed list of tool definitions as `IntegrationTools`. `register` skips an id that is already
 * in the registry, so calling it twice (a restart of the integration) is harmless; a tool that
 * someone ELSE registered under the same id is not told apart and stays as it is.
 */
export function createToolSet(tools: readonly DefinedTool[]): IntegrationTools {
  return {
    register(registry: ToolRegistry): void {
      for (const tool of tools) {
        if (registry.get(tool.metadata.id) === undefined) registry.register(tool);
      }
    },
    ids: () => tools.map((tool) => tool.metadata.id),
  };
}

/** For an integration whose tools come and go at run time (MCP): it registers nothing itself. */
export function createDynamicTools(ids: () => readonly string[]): IntegrationTools {
  return {
    register: () => undefined,
    ids,
  };
}
