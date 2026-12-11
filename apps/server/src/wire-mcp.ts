import {
  createMcpClientManager,
  createMcpPinService,
  createMcpToolProvider,
  createSdkConnection,
  killLiveMcpChildren,
  loadMcpConfigFile,
} from "@anton/integration-mcp";
import type {
  McpClientManager,
  McpLogger,
  McpPinDecisionRecord,
  McpPinService,
  McpToolProvider,
} from "@anton/integration-mcp";
import type { Clock, McpPinStore } from "@anton/domain";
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
  /** Pins and review state (ADR-0046). Required: without it no MCP tool is exposed. */
  readonly pinStore: McpPinStore;
  readonly clock: Clock;
  /** Audit of a pin decision, inside the decision's transaction (P6-04, ADR-0047). */
  readonly recordDecision?: (record: McpPinDecisionRecord) => void;
  /** Servers the user switched off: they are not started (P6-04). */
  readonly disabledServerIds?: ReadonlySet<string>;
}

/** The manager plus the review API (`approvePin`/`rejectPin`); the HTTP and UI are P6-04. */
export interface McpStack {
  readonly manager: McpClientManager;
  /** Absent when nothing is exposed (no registry or no pin store). */
  readonly pins: McpPinService | undefined;
  /** The servers of the config file, with the config's own `enabled`. */
  readonly servers: readonly { readonly id: string; readonly enabled: boolean }[];
  /** Absent when nothing is exposed. */
  readonly provider: McpToolProvider | undefined;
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
): Promise<McpStack> {
  const servers = await loadMcpConfigFile(env[MCP_CONFIG_ENV]);
  const manager = createMcpClientManager({
    servers,
    logger,
    createConnection: (config) => createSdkConnection(config, { hostEnv: env }),
    ...(expose?.disabledServerIds === undefined
      ? {}
      : { disabledServerIds: expose.disabledServerIds }),
  });
  let provider: McpToolProvider | undefined;
  let pins: McpPinService | undefined;
  if (expose !== undefined) {
    pins = createMcpPinService({
      store: expose.pinStore,
      servers,
      clock: expose.clock,
      logger,
      ...(expose.recordDecision === undefined ? {} : { recordDecision: expose.recordDecision }),
    });
    // Pins of servers that left the config are not trusted state: drop them (counts only logged).
    pins.pruneUnconfigured();
    provider = createMcpToolProvider({
      manager,
      registry: expose.registry,
      servers,
      logger,
      pins,
      revokeApprovals: (toolId) => {
        const revoked = expose.revokeApprovals(toolId);
        // Counts only: never arguments or summaries.
        if (revoked > 0) logger.info({ toolId, revoked }, "mcp approvals revoked");
        return revoked;
      },
    });
    const wired = provider;
    manager.onToolsChanged((serverId) => {
      wired.sync(serverId);
    });
    // A review decision changes what may be offered, with no connection event to trigger a sync.
    pins.onDecision((serverId) => {
      wired.sync(serverId);
    });
  }
  // Last resort if the process exits without the shutdown sequence: synchronous SIGKILL.
  process.on("exit", killLiveMcpChildren);
  void manager.start();
  return {
    manager,
    pins,
    provider,
    servers: servers.map((server) => ({ id: server.id, enabled: server.enabled })),
  };
}
