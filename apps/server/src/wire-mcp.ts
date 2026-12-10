import {
  createMcpClientManager,
  createSdkConnection,
  killLiveMcpChildren,
  loadMcpConfigFile,
} from "@anton/integration-mcp";
import type { McpClientManager, McpLogger } from "@anton/integration-mcp";

/** Env var naming the user-owned MCP config file. Unset means no MCP servers (the default). */
export const MCP_CONFIG_ENV = "ANTON_MCP_CONFIG_FILE";

/**
 * Starts the configured, enabled MCP servers. Nothing is exposed to the model yet (P6-02). A bad
 * config file throws so the server stops at startup; a server that fails to connect only shows in
 * health and never blocks startup.
 */
export async function wireMcp(
  env: Readonly<Record<string, string | undefined>>,
  logger: McpLogger,
): Promise<McpClientManager> {
  const servers = await loadMcpConfigFile(env[MCP_CONFIG_ENV]);
  const manager = createMcpClientManager({
    servers,
    logger,
    createConnection: (config) => createSdkConnection(config, { hostEnv: env }),
  });
  // Last resort if the process exits without the shutdown sequence: synchronous SIGKILL.
  process.on("exit", killLiveMcpChildren);
  void manager.start();
  return manager;
}
