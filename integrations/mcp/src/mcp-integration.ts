import { createDynamicTools, createIntegration } from "@anton/tool-registry";
import { IntegrationConfigError, safeIssuePaths } from "@anton/tool-registry";
import type {
  Integration,
  IntegrationErrorCode,
  IntegrationHealthBody,
  IntegrationLogger,
} from "@anton/tool-registry";
import type { Clock, Permission, ScopedSyncCursors } from "@anton/domain";
import { z } from "zod";
import type { McpErrorCode } from "./mcp-error.js";
import type { McpClientManager } from "./manager.js";

/**
 * The part of a server entry the integration contract needs. The transport, command and env stay
 * in the config file and are validated by `mcpServerConfigSchema` where the file is read; this
 * integration only needs to know WHICH server it stands for.
 */
export const mcpServerRefSchema = z
  .object({ id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), enabled: z.boolean() })
  .strict();

export interface McpServerIntegrationOptions {
  /** `{ id, enabled }` of one server of the config file. */
  readonly server: unknown;
  readonly manager: Pick<McpClientManager, "health" | "disableServer" | "enableServer">;
  /** The ids of the tools the provider holds for this server (exact). */
  readonly toolIdsOf: (serverId: string) => readonly string[];
  readonly clock: Clock;
  readonly cursors?: ScopedSyncCursors;
  readonly logger?: IntegrationLogger;
  readonly operationTimeoutMs?: number;
}

// MCP tools get their permissions from the user's config entry per tool, so the integration
// cannot declare a fixed set. The contract says "every permission a tool needs"; for MCP the
// declared set is every permission the user may grant a tool (all but `system.execute`).
const MCP_DECLARABLE: readonly Permission[] = [
  "memory.read",
  "memory.write",
  "files.read",
  "files.write",
  "schedule.write",
  "email.read",
  "email.send",
  "homeassistant.read",
  "homeassistant.control",
  "browser.read",
  "browser.act",
];

const MCP_ERROR_CODES: readonly IntegrationErrorCode[] = [
  "config_invalid",
  "env_missing",
  "connect_failed",
  "connect_timeout",
  "call_timeout",
  "connection_closed",
  "server_not_connected",
  "server_unknown",
  "server_busy",
  "circuit_open",
  "protocol_error",
  "server_config_disabled",
];

function codeOf(error: McpErrorCode | undefined): IntegrationErrorCode | null {
  if (error === undefined) return null;
  const known = MCP_ERROR_CODES.find((code) => code === error);
  return known ?? "internal_error";
}

/**
 * One MCP server as an `Integration` (P7-06, ADR-0056). Start and stop are the manager's
 * `enableServer` and `disableServer`: stopping closes the connection, cancels the retry timer and
 * empties the tool list, which makes the provider unregister the tools and revoke their open
 * approvals. The pins are data and stay. The manager keeps its own connection loop, so a start
 * while it is already connecting is a no-op there.
 */
export function createMcpServerIntegration(options: McpServerIntegrationOptions): Integration {
  const { manager } = options;
  // The id comes from the config, so the entry is read first. Field names only in the error.
  const ref = mcpServerRefSchema.safeParse(options.server);
  if (!ref.success) throw new IntegrationConfigError("mcp", safeIssuePaths(ref.error.issues));
  return createIntegration({
    id: `mcp.${ref.data.id}`,
    // The server id is plain config text, shown as plain text (ADR-0047).
    displayName: ref.data.id,
    configSchema: mcpServerRefSchema,
    config: ref.data,
    clock: options.clock,
    ...(options.cursors === undefined ? {} : { cursors: options.cursors }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.operationTimeoutMs === undefined
      ? {}
      : { operationTimeoutMs: options.operationTimeoutMs }),
    build: (server) => {
      const health = (): IntegrationHealthBody => {
        const entry = manager.health().find((candidate) => candidate.id === server.id);
        if (entry === undefined)
          return { status: "error", errorCode: "server_unknown", detail: null };
        const detail = {
          state: entry.state,
          circuit: entry.circuit,
          inFlightCalls: entry.inFlightCalls,
          failedAttempts: entry.failedAttempts,
        };
        const errorCode = codeOf(entry.lastErrorCode);
        switch (entry.state) {
          case "connected":
            return entry.circuit === "closed"
              ? { status: "ok", errorCode: null, detail }
              : { status: "degraded", errorCode: errorCode ?? "circuit_open", detail };
          case "reconnecting":
            // A reconnect after a recorded failure is an error; a plain retry is only degraded.
            return errorCode === null
              ? { status: "degraded", errorCode: null, detail }
              : { status: "error", errorCode, detail };
          default:
            return { status: "degraded", errorCode: null, detail };
        }
      };
      return {
        permissions: MCP_DECLARABLE,
        tools: createDynamicTools(() => options.toolIdsOf(server.id)),
        start: () => {
          // A server the config leaves off cannot be started from here (the file is the user's
          // trust decision): enableServer refuses it with `server_config_disabled`.
          manager.enableServer(server.id);
        },
        stop: async () => {
          await manager.disableServer(server.id);
        },
        health,
      };
    },
  });
}
