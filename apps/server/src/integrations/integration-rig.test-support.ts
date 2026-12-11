import { fileURLToPath } from "node:url";
import { createSqliteAuditLog, createSqliteMcpPinStore } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import type { Clock } from "@anton/domain";
import {
  createMcpClientManager,
  createMcpPinService,
  createMcpToolProvider,
  createSdkConnection,
  parseMcpConfig,
} from "@anton/integration-mcp";
import type { McpClientManager, McpPinService } from "@anton/integration-mcp";
import type { ToolRegistry } from "@anton/tool-registry";
import { vi, expect } from "vitest";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { wireIntegrations } from "../wire-integrations.js";
import type { IntegrationsStack } from "../wire-integrations.js";

// Test-only composition of the integration registry over a real SQLite database, the real tool
// registry and the real stdio MCP fixture. Nothing is mocked but the clock.

export const MCP_FIXTURE = fileURLToPath(
  new URL("../../../../integrations/mcp/test/fixtures/fake-mcp-server.mjs", import.meta.url),
);

export interface IntegrationRig {
  readonly stack: IntegrationsStack;
  readonly toolRegistry: ToolRegistry;
  readonly manager: McpClientManager;
  readonly pins: McpPinService;
  readonly audit: ReturnType<typeof createSqliteAuditLog>;
  stop(): Promise<void>;
}

export interface IntegrationRigOptions {
  /** The fixture mode. Default `evil-desc`: echo and env_keys are clean, `helper` is flagged. */
  readonly mode?: string;
  /** The `enabled` of the server in the config file. Default true. */
  readonly configEnabled?: boolean;
  readonly autoPin?: boolean;
  readonly clock?: Clock;
  /** Reuse a stack that is already serving routes (the HTTP tests build it before the app starts). */
  readonly stack?: IntegrationsStack;
  /** The tool registry the stack was built over (needed with `stack`). */
  readonly toolRegistry?: ToolRegistry;
}

export function steppingClock(startIso = "2026-12-11T10:00:00.000Z"): Clock {
  let ms = Date.parse(startIso);
  return {
    now: () => {
      ms += 1;
      return new Date(ms);
    },
  };
}

/** Builds the stack the way main.ts does, on `database`. Waits until an enabled server connects. */
export async function buildIntegrationRig(
  database: SqliteDatabase,
  options: IntegrationRigOptions = {},
): Promise<IntegrationRig> {
  const clock = options.clock ?? steppingClock();
  const ids = createIdGenerator();
  const audit = createSqliteAuditLog(database, { clock, ids });
  const toolRegistry = options.toolRegistry ?? createNativeToolRegistry("production");
  const stack = options.stack ?? wireIntegrations({ database, clock, audit, toolRegistry });
  const configEnabled = options.configEnabled ?? true;
  const servers = parseMcpConfig({
    servers: [
      {
        id: "fake",
        transport: "stdio",
        command: process.execPath,
        args: [MCP_FIXTURE, options.mode ?? "evil-desc"],
        enabled: configEnabled,
        autoPin: options.autoPin ?? true,
        connectTimeoutMs: 3000,
        callTimeoutMs: 1000,
        tools: { echo: { risk: "low" } },
      },
    ],
  });
  const manager = createMcpClientManager({
    servers,
    createConnection: (config) => createSdkConnection(config, { hostEnv: {} }),
    reconnectInitialMs: 20,
    reconnectMaxMs: 50,
    disabledServerIds: stack.registry.disabledMcpServerIds(),
  });
  const pins = createMcpPinService({
    store: createSqliteMcpPinStore(database),
    servers,
    clock,
    recordDecision: stack.recordPinDecision,
  });
  const provider = createMcpToolProvider({
    manager,
    registry: toolRegistry,
    servers,
    pins,
    revokeApprovals: () => 0,
  });
  manager.onToolsChanged((id) => provider.sync(id));
  pins.onDecision((id) => provider.sync(id));
  stack.registry.attachMcp({
    servers: servers.map((server) => ({ id: server.id, enabled: server.enabled })),
    manager,
    pins,
    toolIdsOf: (serverId) => provider.registeredIdsFor(serverId),
  });
  stack.registry.applyPersisted();
  await manager.start();
  const expectsConnection = configEnabled && !stack.registry.disabledMcpServerIds().has("fake");
  if (expectsConnection) {
    await vi.waitFor(() => {
      expect(manager.health()[0]?.state).toBe("connected");
    });
  }
  return {
    stack,
    toolRegistry,
    manager,
    pins,
    audit,
    stop: () => manager.stop(),
  };
}

/** The routes' dependencies over a harness database: native tools only, no MCP server. */
export function integrationApiFor(database: SqliteDatabase): {
  readonly integrations: IntegrationsStack["registry"];
} {
  return { integrations: integrationStackFor(database).stack.registry };
}

/** A stack over native tools, remembered so a test can attach an MCP server to it later. */
export function integrationStackFor(database: SqliteDatabase): {
  readonly stack: IntegrationsStack;
  readonly toolRegistry: ToolRegistry;
} {
  const clock = steppingClock();
  const audit = createSqliteAuditLog(database, { clock, ids: createIdGenerator() });
  const toolRegistry = createNativeToolRegistry("production");
  return { stack: wireIntegrations({ database, clock, audit, toolRegistry }), toolRegistry };
}
