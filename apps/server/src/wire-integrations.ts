import { createSqliteIntegrationSettingsStore } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { integrationResourceId } from "@anton/domain";
import type { AuditSink, Clock } from "@anton/domain";
import type { McpPinDecisionRecord } from "@anton/integration-mcp";
import type { Integration, IntegrationLogger, ToolRegistry } from "@anton/tool-registry";
import { createIntegrationRegistry } from "./integrations/integration-registry.js";
import type { IntegrationRegistry } from "./integrations/integration-registry.js";

export interface IntegrationsStack {
  readonly registry: IntegrationRegistry;
  /**
   * The audit write of an MCP pin decision, for `wireMcp`. It runs inside the transaction of the
   * decision, so a failed audit write rolls the decision back (ADR-0041, ADR-0047).
   */
  readonly recordPinDecision: (record: McpPinDecisionRecord) => void;
}

/**
 * Builds the integration registry over the database (P6-04, ADR-0047) and applies the user's
 * stored choices to the tool registry. Native, Obsidian and web-search tools must already be
 * registered. MCP servers attach later (`registry.attachMcp`), when they are wired.
 */
export function wireIntegrations(parts: {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly audit: AuditSink;
  readonly toolRegistry: ToolRegistry;
  readonly obsidianState?: () => string | undefined;
  /** Native, Obsidian and web search as integrations (P7-06). Absent: the bare registry. */
  readonly integrations?: readonly Integration[];
  readonly integrationLogger?: IntegrationLogger;
  readonly revokeApprovalsForTool?: (toolId: string) => number;
}): IntegrationsStack {
  const registry = createIntegrationRegistry({
    settings: createSqliteIntegrationSettingsStore(parts.database),
    audit: parts.audit,
    clock: parts.clock,
    registry: parts.toolRegistry,
    ...(parts.obsidianState === undefined ? {} : { obsidianState: parts.obsidianState }),
    ...(parts.integrations === undefined ? {} : { integrations: parts.integrations }),
    ...(parts.integrationLogger === undefined
      ? {}
      : { integrationLogger: parts.integrationLogger }),
    ...(parts.revokeApprovalsForTool === undefined
      ? {}
      : { revokeApprovalsForTool: parts.revokeApprovalsForTool }),
  });
  registry.applyPersisted();
  return {
    registry,
    recordPinDecision: (record) => {
      parts.audit.record({
        type: "integration.pin_decided",
        actor: "user",
        resourceType: "integration",
        resourceId: integrationResourceId(`mcp.${record.serverId}`),
        metadata: {
          integrationId: `mcp.${record.serverId}`,
          decision: record.decision,
          toolListHash: record.toolListHash,
          toolCount: record.toolCount,
        },
      });
    },
  };
}
