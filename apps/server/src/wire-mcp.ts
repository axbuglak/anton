import {
  createMcpClientManager,
  createMcpToolProvider,
  createSdkConnection,
  killLiveMcpChildren,
  loadMcpConfigFile,
} from "@anton/integration-mcp";
import type { McpClientManager, McpLogger } from "@anton/integration-mcp";
import type { ToolRegistry } from "@anton/tool-registry";

/** Env var naming the user-owned MCP config file. Unset means no MCP servers (the default). */
export const MCP_CONFIG_ENV = "ANTON_MCP_CONFIG_FILE";

export interface McpToolExposure {
  readonly registry: ToolRegistry;
  /**
   * Revokes the open approvals of one tool id and returns how many it revoked. Required: without
   * it a redefined MCP tool could keep an old approval, so nothing is exposed (ADR-0045).
   */
  readonly revokeApprovals: (toolId: string) => number;
}

/**
 * Starts the configured, enabled MCP servers and keeps their tools in the registry as
 * `mcp.<server>.<tool>` (ADR-0045). A bad config file throws so the server stops at startup; a
 * server that fails to connect only shows in health and never blocks startup. With no `expose`
 * the servers still run but nothing is exposed.
 */
export async function wireMcp(
  env: Readonly<Record<string, string | undefined>>,
  logger: McpLogger,
  expose?: McpToolExposure,
): Promise<McpClientManager> {
  const servers = await loadMcpConfigFile(env[MCP_CONFIG_ENV]);
  const manager = createMcpClientManager({
    servers,
    logger,
    createConnection: (config) => createSdkConnection(config, { hostEnv: env }),
  });
  if (expose !== undefined) {
    const provider = createMcpToolProvider({
      manager,
      registry: expose.registry,
      servers,
      logger,
      revokeApprovals: (toolId) => {
        const revoked = expose.revokeApprovals(toolId);
        // Counts only: never arguments or summaries.
        if (revoked > 0) logger.info({ toolId, revoked }, "mcp approvals revoked");
        return revoked;
      },
    });
    manager.onToolsChanged((serverId) => {
      provider.sync(serverId);
    });
  }
  // Last resort if the process exits without the shutdown sequence: synchronous SIGKILL.
  process.on("exit", killLiveMcpChildren);
  void manager.start();
  return manager;
}
