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
import type {
  Integration,
  IntegrationHealthReport,
  IntegrationLogger,
  ToolMetadata,
  ToolRegistry,
} from "@anton/tool-registry";
import { createMcpServerIntegration } from "@anton/integration-mcp";
import {
  NATIVE_INTEGRATION_ID,
  OBSIDIAN_INTEGRATION_ID,
  SEARCH_TOOLS_ID,
  WEB_SEARCH_INTEGRATION_ID,
  isBuiltinNativeTool,
} from "./builtin-integrations.js";
import { IntegrationRequestError, IntegrationStopError } from "./integration-errors.js";

const NATIVE_ID = NATIVE_INTEGRATION_ID;
const OBSIDIAN_ID = OBSIDIAN_INTEGRATION_ID;
const WEB_SEARCH_ID = WEB_SEARCH_INTEGRATION_ID;
const HOME_ASSISTANT_ID = "home_assistant";
const MCP_PREFIX = "mcp.";
const OBSIDIAN_TOOL_PREFIX = "obsidian.";
const WEB_SEARCH_TOOL_ID = "web.search";
const TELEGRAM_ID = "telegram";

const FIXED_LABELS: Readonly<Record<string, string>> = {
  [NATIVE_ID]: "Built-in tools",
  [OBSIDIAN_ID]: "Obsidian",
  [WEB_SEARCH_ID]: "Web search (Brave)",
  [HOME_ASSISTANT_ID]: "Home Assistant",
  [TELEGRAM_ID]: "Telegram",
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
  /** The vault watcher state word, when a vault is open. Superseded by an Obsidian integration. */
  readonly obsidianState?: () => string | undefined;
  /**
   * The built-in integrations the process has: native, Obsidian and web search (the last two only
   * when configured). They own the start and stop of what they run and report health (P7-06,
   * ADR-0056). MCP servers attach later with `attachMcp`.
   */
  readonly integrations?: readonly Integration[];
  /** Passed to the MCP server integrations: failure class and closed code only. */
  readonly integrationLogger?: IntegrationLogger;
  /**
   * Revokes the open approvals of one tool and returns how many (the revoker MCP removal uses).
   * Switching an integration off revokes the approvals of all its tools, so a pending approval
   * cannot become usable again by switching the integration back on before it expires.
   */
  readonly revokeApprovalsForTool?: (toolId: string) => number;
}

export interface IntegrationChange {
  readonly changed: boolean;
  /** After an enable: how the start went (a closed code). Absent otherwise. */
  readonly health?: {
    readonly status: "ok" | "degraded" | "error";
    readonly errorCode: string | null;
  };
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
  /** Starts every built-in integration that is effectively enabled. Call once, after the wiring. */
  startEnabled(): Promise<void>;
  /** Stops every integration this registry holds, keeping all data. Safe to call twice. */
  stopAll(): Promise<void>;
  /**
   * Whether the model may be offered this tool. False only for a tool of an integration whose
   * health is `error`. `degraded` is still offered (ADR-0056): a rate limit or a reconnect is
   * transient, the call itself fails with a typed result, and hiding the tool would stop the
   * model from trying again. A tool nobody owns is healthy.
   */
  isToolHealthy(tool: ToolMetadata): boolean;
}

function kindOf(id: string): Kind {
  if (id === NATIVE_ID) return "native";
  if (id === OBSIDIAN_ID) return "obsidian";
  if (id === WEB_SEARCH_ID) return "web_search";
  if (id === HOME_ASSISTANT_ID) return "home_assistant";
  if (id === TELEGRAM_ID) return "telegram";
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
  // The built-in integrations by id, and one MCP integration per server once MCP is attached.
  const builtins = new Map<string, Integration>(
    (deps.integrations ?? []).map((integration) => [integration.id, integration]),
  );
  const mcpIntegrations = new Map<string, Integration>();

  function integrationOf(id: string): Integration | undefined {
    return builtins.get(id) ?? mcpIntegrations.get(id);
  }

  function integrationIds(): string[] {
    return [
      NATIVE_ID,
      OBSIDIAN_ID,
      WEB_SEARCH_ID,
      // Only when it is configured, like the others that exist only with their environment.
      ...(builtins.has(HOME_ASSISTANT_ID) ? [HOME_ASSISTANT_ID] : []),
      // Only when configured (a token and both allowlists): it has no tools to prove it exists.
      ...(builtins.has(TELEGRAM_ID) ? [TELEGRAM_ID] : []),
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
    return isBuiltinNativeTool(metadata.id) ? NATIVE_ID : undefined;
  }

  function toolsOf(id: string): ToolMetadata[] {
    const owned = builtins.get(id);
    if (owned !== undefined) {
      return owned.tools
        .ids()
        .map((toolId) => registry.get(toolId))
        .filter((metadata): metadata is ToolMetadata => metadata !== undefined);
    }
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
    if (id === TELEGRAM_ID) return builtins.has(TELEGRAM_ID);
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

  /** The contract's report as the settings DTO. The state word and counters come from the source. */
  function toHealthDto(report: IntegrationHealthReport): IntegrationHealth | null {
    if (report.detail === null && report.errorCode === null) return null;
    return {
      state: report.detail?.state ?? report.status,
      lastErrorCode: report.errorCode,
      circuit: report.detail?.circuit ?? null,
      inFlightCalls: report.detail?.inFlightCalls ?? null,
      failedAttempts: report.detail?.failedAttempts ?? null,
    };
  }

  function reportOf(id: string): IntegrationHealthReport | undefined {
    if (serverIdOf(id) !== undefined && mcp === undefined) return undefined;
    return integrationOf(id)?.health();
  }

  function healthOf(id: string): IntegrationHealth | null {
    const report = reportOf(id);
    if (report !== undefined) return toHealthDto(report);
    // Without an Obsidian integration (a bare registry in a test) only the watcher word is known.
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
    if (serverIdOf(id) === undefined) {
      const status = reportOf(id)?.status;
      if (status === "error") return "error";
      return status === "degraded" || health?.state === "degraded" ? "degraded" : "ok";
    }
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

  const toggleQueues = new Map<string, Promise<void>>();

  async function applyEnabled(
    id: string,
    enabled: boolean,
    actor: ApprovalActor,
  ): Promise<IntegrationChange> {
    requireKnown(id);
    const all = choices();
    if (!configEnabled(id)) {
      // The file is the user's deliberate trust decision: the API never overrides it.
      if (enabled) throw new IntegrationRequestError("config_disabled");
      return { changed: false };
    }
    if ((all.integrations.get(id) ?? true) === enabled) return { changed: false };
    const row = { integrationId: id, toolId: null, enabled, updatedAt: nowIso() };
    const integration = integrationOf(id);
    if (integration !== undefined) {
      if (enabled) {
        persist(row, actor);
        // The flags first, so a tool registered by the start is already in the right state.
        applyToRegistry(id, choices());
        await integration.start();
        const report = integration.health();
        return { changed: true, health: { status: report.status, errorCode: report.errorCode } };
      } else {
        // The tools are rejected from this moment, before the stop can take any time (a call
        // during a pending stop must not run). A failure restores the stored state below.
        const before = toolsOf(id).map((metadata) => [metadata.id, metadata.enabled] as const);
        for (const [toolId] of before) registry.setEnabledPreference(toolId, false);
        // Puts every flag back (also the preference of an MCP tool the stop unregistered).
        const restore = (): void => {
          for (const [toolId, was] of before) registry.setEnabledPreference(toolId, was);
          applyToRegistry(id, choices());
        };
        // Runtime next: stops listeners, timers and connections, and for MCP drops the tools
        // (revoking their approvals). `stop` never throws and keeps all data. If the audited
        // write fails the integration is started again, so a failed change changes nothing.
        await integration.stop();
        // `stop` never rejects: a failed stop shows as the closed code `stop_failed`. Nothing
        // is stored and the integration is brought back, as before the contract (ADR-0047).
        if (integration.health().errorCode === "stop_failed") {
          await integration.start();
          restore();
          throw new IntegrationStopError();
        }
        try {
          persist(row, actor);
        } catch (error) {
          await integration.start();
          restore();
          throw error;
        }
        for (const [toolId] of before) deps.revokeApprovalsForTool?.(toolId);
        // An MCP server's tools are gone and come back with their own stored flags.
        if (serverIdOf(id) !== undefined) {
          for (const [toolId, was] of before) registry.setEnabledPreference(toolId, was);
        }
        applyToRegistry(id, choices());
      }
    } else {
      const toolIds = enabled ? [] : toolsOf(id).map((metadata) => metadata.id);
      persist(row, actor);
      for (const toolId of toolIds) deps.revokeApprovalsForTool?.(toolId);
      applyToRegistry(id, choices());
    }
    return { changed: true };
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
      // Unknown ids fail at once, before anything is queued.
      requireKnown(id);
      // One change at a time per integration: two concurrent toggles can neither lose an update
      // nor interleave a stop with a start.
      const previous = toggleQueues.get(id) ?? Promise.resolve();
      const run = previous.then(() => applyEnabled(id, enabled, actor));
      toggleQueues.set(
        id,
        run.then(
          () => undefined,
          () => undefined,
        ),
      );
      return await run;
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
      mcpIntegrations.clear();
      for (const server of source.servers) {
        mcpIntegrations.set(
          `${MCP_PREFIX}${server.id}`,
          createMcpServerIntegration({
            server,
            manager: source.manager,
            toolIdsOf: source.toolIdsOf,
            clock: deps.clock,
            ...(deps.integrationLogger === undefined ? {} : { logger: deps.integrationLogger }),
          }),
        );
      }
      // The manager is already connecting these servers, so this only records the state. Without
      // it a later stop of a never-started integration would be a no-op and the server would
      // keep running. A server the user or the file switched off stays stopped.
      const all = choices();
      for (const [id, integration] of mcpIntegrations) {
        if (effectiveEnabled(id, all)) void integration.start();
      }
    },

    async startEnabled() {
      const all = choices();
      for (const [id, integration] of [...builtins, ...mcpIntegrations]) {
        // A switched-off or config-disabled integration stays stopped: starting it would undo
        // the user's choice (an MCP start re-enables the server).
        if (effectiveEnabled(id, all)) await integration.start();
      }
    },

    async stopAll() {
      for (const integration of [...mcpIntegrations.values(), ...builtins.values()]) {
        await integration.stop();
      }
    },

    isToolHealthy(tool) {
      for (const integration of [...builtins.values(), ...mcpIntegrations.values()]) {
        if (!integration.tools.ids().includes(tool.id)) continue;
        return integration.health().status !== "error";
      }
      return true;
    },
  };
}
