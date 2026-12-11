// Entry point: reads the config, creates the real provider and starts the server.
import { DatabaseError } from "@anton/database";
import type { McpPinStore } from "@anton/domain";
import { SystemPromptError, loadSystemPrompt } from "./application/index.js";
import { PolicyConfigError } from "@anton/policy";
import { createSystemClock } from "./clock/system-clock.js";
import { ConfigError } from "./config/config-error.js";
import { loadConfig } from "./config/load-config.js";
import { installShutdownHandlers } from "./lifecycle/graceful-shutdown.js";
import { createLogger } from "./logging/create-logger.js";
import { createModelProvider, modelIdOf } from "./providers/create-model-provider.js";
import { createProviderMetrics } from "./system/provider-metrics.js";
import { createProviderCallLogger } from "./providers/log-provider-call.js";
import { loggerOptionsFor, startServer } from "./start-server.js";
import { defaultWebRoot } from "./app/serve-web.js";
import { createNativeToolRegistry } from "./tools/native-tools.js";
import { wireMcp } from "./wire-mcp.js";
import type { IntegrationsStack } from "./wire-integrations.js";

const EXIT_CODE_INVALID_CONFIG = 1;
const EXIT_CODE_STARTUP_FAILURE = 1;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(loggerOptionsFor(config));
  // Fails fast, before the database opens: a server without its behavior text must not start.
  const systemPrompt = loadSystemPrompt();
  logger.info({ promptVersion: systemPrompt.versionId }, "system prompt loaded");

  // Only the chat services consume the provider. Without a gateway they build no chat service.
  const providerMetrics = createProviderMetrics({ now: () => new Date() });
  const logProviderCall = createProviderCallLogger(logger);
  const modelProvider = createModelProvider(config.gateway, {
    onCall: (event) => {
      logProviderCall(event);
      providerMetrics.record(event);
    },
  });
  if (config.gateway.provider !== undefined) {
    logger.info(
      { providerId: modelProvider?.id, model: config.gateway.model },
      "model provider ready",
    );
  }

  // The UI is served in production only (Vite serves it in development, ADR-0060).
  const webRoot = config.environment === "production" ? defaultWebRoot() : undefined;
  if (config.environment === "production" && webRoot === undefined) {
    logger.warn({}, "web UI build not found (apps/web/dist): serving the API only");
  }

  let revokeApprovalsForTool: ((toolId: string) => number) | undefined;
  let mcpPinStore: McpPinStore | undefined;
  let integrations: IntegrationsStack | undefined;
  const toolRegistry = createNativeToolRegistry(config.environment);
  const server = await startServer({
    config,
    ...(webRoot === undefined ? {} : { webRoot }),
    modelProvider,
    providerMetrics,
    logger,
    systemPrompt,
    modelId: modelIdOf(config.gateway),
    toolRegistry,
    onApprovalRevoker: (revoke) => {
      revokeApprovalsForTool = revoke;
    },
    onMcpPinStore: (store) => {
      mcpPinStore = store;
    },
    onIntegrations: (stack) => {
      integrations = stack;
    },
  });
  // After the server: MCP tools join the same registry the chat services already read (ADR-0045).
  const mcp = await wireMcp(
    process.env,
    logger,
    revokeApprovalsForTool === undefined || mcpPinStore === undefined
      ? undefined
      : {
          registry: toolRegistry,
          revokeApprovals: revokeApprovalsForTool,
          pinStore: mcpPinStore,
          clock: createSystemClock(),
          ...(integrations === undefined
            ? {}
            : {
                recordDecision: integrations.recordPinDecision,
                disabledServerIds: integrations.registry.disabledMcpServerIds(),
              }),
        },
  );
  const attachedProvider = mcp.provider;
  if (integrations !== undefined && attachedProvider !== undefined && mcp.pins !== undefined) {
    integrations.registry.attachMcp({
      servers: mcp.servers,
      manager: mcp.manager,
      pins: mcp.pins,
      toolIdsOf: (serverId) => attachedProvider.registeredIdsFor(serverId),
    });
    // MCP tools register as the servers connect and pick up the stored choices by id.
    integrations.registry.applyPersisted();
  }
  installShutdownHandlers({
    server: {
      close: async () => {
        // In parallel; a failure of either must not skip the other, and a server failure still fails.
        const [, serverResult] = await Promise.allSettled([mcp.manager.stop(), server.close()]);
        if (serverResult.status === "rejected") throw serverResult.reason;
      },
    },
    logger,
    signals: process,
    exit: (code) => process.exit(code),
  });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    // The message lists variable names and problems only, never values.
    console.error(error.message);
    process.exit(EXIT_CODE_INVALID_CONFIG);
  }
  if (error instanceof SystemPromptError) {
    // Fixed text, never the path or the content.
    console.error(`System prompt failed to load (${error.code}): ${error.message}`);
    process.exit(EXIT_CODE_STARTUP_FAILURE);
  }
  if (error instanceof PolicyConfigError) {
    // Fixed text and key paths only, never the file content.
    const where = error.paths.length === 0 ? "" : ` (${error.paths.join(", ")})`;
    console.error(`Policy file refused (${error.code}): ${error.message}${where}`);
    process.exit(EXIT_CODE_INVALID_CONFIG);
  }
  if (error instanceof DatabaseError) {
    // Database error messages are fixed text plus a migration version or name, never SQL or rows.
    console.error(`Database startup failed (${error.code}): ${error.message}`);
    process.exit(EXIT_CODE_STARTUP_FAILURE);
  }
  console.error("Failed to start the server:", error instanceof Error ? error.message : error);
  process.exit(EXIT_CODE_STARTUP_FAILURE);
});
