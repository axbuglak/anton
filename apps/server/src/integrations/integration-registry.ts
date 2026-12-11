import { integrationResourceId } from "@anton/domain";
import type {
  ApprovalActor,
  AuditSink,
  Clock,
  IntegrationSetting,
  IntegrationSettingsStore,
} from "@anton/domain";
import { McpError } from "@anton/integration-mcp";
import type { McpClientManager, McpPinReviewView, McpPinService } from "@anton/integration-mcp";
import type {
  IntegrationDetail,
  IntegrationDto,
  IntegrationHealth,
  IntegrationPinDecisionRequest,
  IntegrationReview,
  IntegrationTool,
} from "@anton/shared";
import type { ToolMetadata, ToolRegistry } from "@anton/tool-registry";
import { IntegrationRequestError } from "./integration-errors.js";

const NATIVE_ID = "native";
const OBSIDIAN_ID = "obsidian";
const WEB_SEARCH_ID = "web_search";
const MCP_PREFIX = "mcp.";
const OBSIDIAN_TOOL_PREFIX = "obsidian.";
const WEB_SEARCH_TOOL_ID = "web.search";
// Discovery plumbing, not an integration: the model needs it to find any other tool.
const SEARCH_TOOLS_ID = "search_tools";

const FIXED_LABELS: Readonly<Record<string, string>> = {
  [NATIVE_ID]: "Built-in tools",
  [OBSIDIAN_ID]: "Obsidian",
  [WEB_SEARCH_ID]: "Web search (Brave)",
};

type Kind = IntegrationDto["kind"];

/** What the aggregate needs from the MCP side. Attached after the servers are wired. */
export interface McpIntegrationSource {
  /** The servers of the config file, with the config's own `enabled`. */
  readonly servers: readonly { readonly id: string; readonly enabled: boolean }[];
  readonly manager: Pick<McpClientManager, "health" | "disableServer" | "enableServer">;
  readonly pins: Pick<McpPinService, "review" | "approvePin" | "rejectPin" | "revokePin">;
  /** The registered tool ids of one server. */
  readonly toolIdsOf: (serverId: string) => readonly string[];
}

export interface IntegrationRegistryDeps {
  readonly settings: IntegrationSettingsStore;
  /** Fail closed: a change and its audit row are one transaction (ADR-0041, ADR-0047). */
  readonly audit: AuditSink;
  readonly clock: Clock;
  readonly registry: ToolRegistry;
  /** The vault watcher state word, when a vault is open. */
  readonly obsidianState?: () => string | undefined;
}

export interface IntegrationChange {
  readonly changed: boolean;
}

export interface IntegrationRegistry {
  list(): readonly IntegrationDto[];
  /** Undefined for an id that is not a known integration. */
  detail(id: string): IntegrationDetail | undefined;
  setEnabled(id: string, enabled: boolean, actor: ApprovalActor): Promise<IntegrationChange>;
  setToolEnabled(
    id: string,
    toolId: string,
    enabled: boolean,
    actor: ApprovalActor,
  ): IntegrationChange;
  approvePins(id: string, request: IntegrationPinDecisionRequest): number;
  rejectPins(id: string, request: IntegrationPinDecisionRequest): number;
  revokePin(id: string, toolName: string): number;
  /** Applies every stored choice to the tool registry. Call once at startup, before any run. */
  applyPersisted(): void;
  /** The MCP server ids the user switched off, for the manager to skip at startup. */
  disabledMcpServerIds(): ReadonlySet<string>;
  attachMcp(source: McpIntegrationSource): void;
}

function kindOf(id: string): Kind {
  if (id === NATIVE_ID) return "native";
  if (id === OBSIDIAN_ID) return "obsidian";
  if (id === WEB_SEARCH_ID) return "web_search";
  return "mcp";
}

function toolDto(metadata: ToolMetadata, choice: boolean): IntegrationTool {
  return {
    id: metadata.id,
    name: metadata.name,
    enabled: metadata.enabled,
    toolEnabled: choice,
    risk: metadata.risk,
    source: metadata.source,
  };
}

function toSummary(detail: IntegrationDetail): IntegrationDto {
  return {
    id: detail.id,
    kind: detail.kind,
    displayName: detail.displayName,
    enabled: detail.enabled,
    configEnabled: detail.configEnabled,
    status: detail.status,
    health: detail.health,
    toolCount: detail.toolCount,
    enabledToolCount: detail.enabledToolCount,
    needsReviewCount: detail.needsReviewCount,
  };
}

function reviewDto(view: McpPinReviewView): IntegrationReview {
  return {
    toolListHash: view.toolListHash,
    updatedAt: view.updatedAt,
    tools: view.tools.map((tool) => ({
      name: tool.name,
      definitionHash: tool.definitionHash,
      status: tool.status,
      suspiciousCodes: [...tool.suspiciousCodes],
    })),
  };
}

/**
 * One aggregate over native tools, Obsidian, web search and MCP servers behind a common status
 * (ADR-0047). The tool registry stays the one place a tool's `enabled` is read at call time, so a
 * switch takes effect at the next call of a run already in progress. The user's choices are flags
 * in SQLite; the config file is the baseline and the API can only switch OFF what it allows.
 * Nothing here returns a description or any server text other than a raw MCP tool name.
 */
export function createIntegrationRegistry(deps: IntegrationRegistryDeps): IntegrationRegistry {
  const { settings, registry } = deps;
  let mcp: McpIntegrationSource | undefined;

  function integrationIds(): string[] {
    return [
      NATIVE_ID,
      OBSIDIAN_ID,
      WEB_SEARCH_ID,
      ...(mcp?.servers.map((server) => `${MCP_PREFIX}${server.id}`) ?? []),
    ];
  }

  function isKnown(id: string): boolean {
    return integrationIds().includes(id);
  }

  function serverIdOf(id: string): string | undefined {
    return id.startsWith(MCP_PREFIX) ? id.slice(MCP_PREFIX.length) : undefined;
  }

  function nativeGroupOf(metadata: ToolMetadata): string | undefined {
    if (metadata.source !== "native" || metadata.id === SEARCH_TOOLS_ID) return undefined;
    if (metadata.id.startsWith(OBSIDIAN_TOOL_PREFIX)) return OBSIDIAN_ID;
    if (metadata.id === WEB_SEARCH_TOOL_ID) return WEB_SEARCH_ID;
    return NATIVE_ID;
  }

  function toolsOf(id: string): ToolMetadata[] {
    const serverId = serverIdOf(id);
    if (serverId !== undefined) {
      return (mcp?.toolIdsOf(serverId) ?? [])
        .map((toolId) => registry.get(toolId))
        .filter((metadata): metadata is ToolMetadata => metadata !== undefined);
    }
    return registry.list().filter((metadata) => nativeGroupOf(metadata) === id);
  }

  function configEnabled(id: string): boolean {
    const serverId = serverIdOf(id);
    if (serverId !== undefined)
      return mcp?.servers.find((s) => s.id === serverId)?.enabled === true;
    if (id === NATIVE_ID) return true;
    // Obsidian and web search exist only when the environment configured them.
    return toolsOf(id).length > 0;
  }

  interface Choices {
    readonly integrations: Map<string, boolean>;
    readonly tools: Map<string, boolean>;
  }

  function choices(): Choices {
    const integrations = new Map<string, boolean>();
    const tools = new Map<string, boolean>();
    for (const row of settings.list()) {
      if (row.toolId === null) integrations.set(row.integrationId, row.enabled);
      else tools.set(`${row.integrationId}\u0000${row.toolId}`, row.enabled);
    }
    return { integrations, tools };
  }

  const toolKey = (id: string, toolId: string): string => `${id}\u0000${toolId}`;

  function effectiveEnabled(id: string, all: Choices): boolean {
    return configEnabled(id) && (all.integrations.get(id) ?? true);
  }

  // What each tool's own metadata said before any stored choice touched it. A tool registered
  // `enabled: false` must stay off unless the user explicitly turned it on.
  const registeredDefaults = new Map<string, boolean>();
  function defaultOf(metadata: ToolMetadata): boolean {
    const known = registeredDefaults.get(metadata.id);
    if (known !== undefined) return known;
    registeredDefaults.set(metadata.id, metadata.enabled);
    return metadata.enabled;
  }

  /** Brings the registry's flags in line with the integration flag and the tool choices. */
  function applyToRegistry(id: string, all: Choices): void {
    const integrationOn = serverIdOf(id) !== undefined ? true : effectiveEnabled(id, all);
    for (const metadata of toolsOf(id)) {
      const choice = all.tools.get(toolKey(id, metadata.id)) ?? defaultOf(metadata);
      registry.setEnabledPreference(metadata.id, integrationOn && choice);
    }
  }

  function healthOf(id: string): IntegrationHealth | null {
    const serverId = serverIdOf(id);
    if (serverId !== undefined) {
      const health = mcp?.manager.health().find((entry) => entry.id === serverId);
      if (health === undefined) return null;
      return {
        state: health.state,
        lastErrorCode: health.lastErrorCode ?? null,
        circuit: health.circuit,
        inFlightCalls: health.inFlightCalls,
        failedAttempts: health.failedAttempts,
      };
    }
    if (id === OBSIDIAN_ID) {
      const state = deps.obsidianState?.();
      if (state === undefined) return null;
      return {
        state,
        lastErrorCode: null,
        circuit: null,
        inFlightCalls: null,
        failedAttempts: null,
      };
    }
    return null;
  }

  function reviewOf(id: string): McpPinReviewView | undefined {
    const serverId = serverIdOf(id);
    if (serverId === undefined || mcp === undefined) return undefined;
    return mcp.pins.review(serverId);
  }

  function statusOf(
    id: string,
    all: Choices,
    health: IntegrationHealth | null,
    needsReview: number,
  ): IntegrationDto["status"] {
    if (!configEnabled(id)) return serverIdOf(id) === undefined ? "not_configured" : "disabled";
    if (!effectiveEnabled(id, all)) return "disabled";
    if (serverIdOf(id) === undefined) return health?.state === "degraded" ? "degraded" : "ok";
    switch (health?.state) {
      case "connected":
        if (health.circuit !== "closed") return "degraded";
        return needsReview > 0 ? "needs_review" : "ok";
      case "reconnecting":
        return health.lastErrorCode === null ? "degraded" : "error";
      case "disabled":
        return "disabled";
      default:
        return "degraded";
    }
  }

  function summarize(id: string, all: Choices): IntegrationDetail {
    const serverId = serverIdOf(id);
    const review = reviewOf(id);
    const tools = toolsOf(id).map((metadata) =>
      toolDto(metadata, all.tools.get(toolKey(id, metadata.id)) ?? defaultOf(metadata)),
    );
    const needsReviewCount =
      review?.tools.filter((tool) => tool.status === "needs_review").length ?? 0;
    const health = healthOf(id);
    return {
      id,
      kind: kindOf(id),
      displayName: serverId ?? FIXED_LABELS[id] ?? id,
      enabled: effectiveEnabled(id, all),
      configEnabled: configEnabled(id),
      status: statusOf(id, all, health, needsReviewCount),
      health,
      toolCount: tools.length,
      enabledToolCount: tools.filter((tool) => tool.enabled).length,
      needsReviewCount,
      tools,
      review: review === undefined ? null : reviewDto(review),
    };
  }

  function requireKnown(id: string): void {
    if (!isKnown(id)) throw new IntegrationRequestError("not_found");
  }

  function requireMcp(id: string): { source: McpIntegrationSource; serverId: string } {
    requireKnown(id);
    const serverId = serverIdOf(id);
    if (serverId === undefined || mcp === undefined) throw new IntegrationRequestError("not_found");
    return { source: mcp, serverId };
  }

  function persist(row: IntegrationSetting, actor: ApprovalActor): void {
    // The audit row is in the same transaction: no audit row, no change (fail closed).
    settings.save(row, () => {
      deps.audit.record({
        type: "integration.toggled",
        actor,
        resourceType: "integration",
        resourceId: integrationResourceId(row.integrationId),
        metadata: {
          integrationId: row.integrationId,
          toolId: row.toolId ?? undefined,
          enabled: row.enabled,
        },
      });
    });
  }

  const nowIso = (): string => deps.clock.now().toISOString();

  function decide(
    run: (pins: McpIntegrationSource["pins"], serverId: string) => number,
    id: string,
  ): number {
    const { source, serverId } = requireMcp(id);
    try {
      return run(source.pins, serverId);
    } catch (error) {
      if (error instanceof McpError && error.code === "stale_review") {
        throw new IntegrationRequestError("stale_review");
      }
      if (error instanceof McpError && error.code === "unknown_tool") {
        throw new IntegrationRequestError("not_found");
      }
      throw error;
    }
  }

  return {
    list() {
      const all = choices();
      return integrationIds().map((id) => toSummary(summarize(id, all)));
    },

    detail(id) {
      return isKnown(id) ? summarize(id, choices()) : undefined;
    },

    async setEnabled(id, enabled, actor) {
      requireKnown(id);
      const all = choices();
      if (!configEnabled(id)) {
        // The file is the user's deliberate trust decision: the API never overrides it.
        if (enabled) throw new IntegrationRequestError("config_disabled");
        return { changed: false };
      }
      if ((all.integrations.get(id) ?? true) === enabled) return { changed: false };
      const row = { integrationId: id, toolId: null, enabled, updatedAt: nowIso() };
      const serverId = serverIdOf(id);
      if (serverId !== undefined && mcp !== undefined) {
        if (enabled) {
          persist(row, actor);
          mcp.manager.enableServer(serverId);
        } else {
          // Runtime first: stops reconnects and drops the tools (revoking their approvals). If it
          // throws nothing is stored; if the audited write fails the server is brought back.
          await mcp.manager.disableServer(serverId);
          try {
            persist(row, actor);
          } catch (error) {
            mcp.manager.enableServer(serverId);
            throw error;
          }
        }
      } else {
        persist(row, actor);
        applyToRegistry(id, choices());
      }
      return { changed: true };
    },

    setToolEnabled(id, toolId, enabled, actor) {
      requireKnown(id);
      if (!toolsOf(id).some((metadata) => metadata.id === toolId)) {
        throw new IntegrationRequestError("not_found");
      }
      const all = choices();
      const current = toolsOf(id).find((metadata) => metadata.id === toolId);
      const before = all.tools.get(toolKey(id, toolId)) ?? (current ? defaultOf(current) : true);
      if (before === enabled) return { changed: false };
      persist({ integrationId: id, toolId, enabled, updatedAt: nowIso() }, actor);
      applyToRegistry(id, choices());
      return { changed: true };
    },

    approvePins: (id, request) =>
      decide(
        (pins, serverId) =>
          pins.approvePin(serverId, {
            toolListHash: request.toolListHash,
            ...(request.tools === undefined ? {} : { tools: request.tools }),
          }),
        id,
      ),

    rejectPins: (id, request) =>
      decide(
        (pins, serverId) =>
          pins.rejectPin(serverId, {
            toolListHash: request.toolListHash,
            ...(request.tools === undefined ? {} : { tools: request.tools }),
          }),
        id,
      ),

    revokePin: (id, toolName) => decide((pins, serverId) => pins.revokePin(serverId, toolName), id),

    applyPersisted() {
      const all = choices();
      for (const id of integrationIds()) {
        if (serverIdOf(id) === undefined) applyToRegistry(id, all);
      }
      // MCP tools are not registered yet (the servers connect later): the registry remembers the
      // flag by id and applies it the moment the tool is registered.
      for (const [key, enabled] of all.tools) {
        const [id, toolId] = key.split("\u0000");
        if (id !== undefined && toolId !== undefined && serverIdOf(id) !== undefined) {
          registry.setEnabledPreference(toolId, enabled);
        }
      }
    },

    disabledMcpServerIds() {
      const off = new Set<string>();
      for (const row of settings.list()) {
        const serverId = serverIdOf(row.integrationId);
        if (row.toolId === null && !row.enabled && serverId !== undefined) off.add(serverId);
      }
      return off;
    },

    attachMcp(source) {
      mcp = source;
    },
  };
}
