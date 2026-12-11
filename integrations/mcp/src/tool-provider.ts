import type { ToolRegistry } from "@anton/tool-registry";
import type { McpServerConfig } from "./config.js";
import type { McpClientManager, McpLogger } from "./manager.js";
import { mapMcpTool } from "./map-tool.js";
import type { McpPinService } from "./pin-service.js";
import type { MappedMcpTool, McpToolRejection } from "./map-tool.js";
import { mcpToolId } from "./tool-id.js";

export interface McpToolSyncReport {
  readonly registered: readonly string[];
  readonly removed: readonly string[];
  /** Same ID, different schema, description, risk or permissions: replaced and re-validated. */
  readonly changed: readonly string[];
  readonly rejected: number;
}

export interface McpToolProvider {
  /** Brings the registry in line with what the server offers now. Never throws. */
  sync(serverId: string): McpToolSyncReport;
  /** IDs of the MCP tools this provider holds in the registry. */
  registeredIds(): readonly string[];
  /** The IDs this provider holds for one server (exact: no guessing from the folded id). */
  registeredIdsFor(serverId: string): readonly string[];
}

export interface McpToolProviderOptions {
  readonly manager: Pick<McpClientManager, "tools" | "callTool">;
  readonly registry: ToolRegistry;
  readonly servers: readonly McpServerConfig[];
  readonly logger?: McpLogger;
  /**
   * Revokes every open approval of one tool id and returns how many it revoked. An approval binds
   * to the tool id and the argument hash, not to the definition, so it is revoked on EVERY removal
   * and BEFORE every registration (first one after a restart included), never trusting memory
   * (ADR-0045). If it throws, that one tool is left unregistered (fail closed).
   */
  readonly revokeApprovals?: (toolId: string) => number;
  /**
   * Pinning and review (ADR-0046). When present, only tools the user approved are registered; a
   * new, changed or flagged tool waits for review. Without it every discovered tool is offered
   * (unit tests only: the server wiring always passes it).
   */
  readonly pins?: McpPinService;
}

interface Held {
  readonly serverId: string;
  fingerprint: string;
  generation: number;
}

const EMPTY: McpToolSyncReport = { registered: [], removed: [], changed: [], rejected: 0 };

/**
 * The adapter between MCP discovery and the source-agnostic registry (Adapter). It only ever
 * registers through `registry.register`, so every tool goes through the same metadata validation
 * and, at call time, the same pipeline as a native tool.
 */
export function createMcpToolProvider(options: McpToolProviderOptions): McpToolProvider {
  const { manager, registry, logger } = options;
  const configs = new Map(options.servers.map((server) => [server.id, server]));
  const held = new Map<string, Held>();

  function sync(serverId: string): McpToolSyncReport {
    const config = configs.get(serverId);
    if (config === undefined) return EMPTY;
    try {
      return syncServer(config);
    } catch {
      // Fail closed: when anything is off, the server's tools are removed, never kept stale.
      logger?.warn({ serverId }, "mcp tool sync failed");
      return { ...EMPTY, removed: removeAll(serverId) };
    }
  }

  /** True when the approvals are gone. A failure is logged by code only and means "not safe". */
  function revokeFor(serverId: string, toolId: string): boolean {
    if (options.revokeApprovals === undefined) return false;
    try {
      options.revokeApprovals(toolId);
      return true;
    } catch (error) {
      logger?.warn(
        { serverId, toolId, code: "approval_revoke_failed", errorClass: errorClassOf(error) },
        "mcp approval revoke failed",
      );
      return false;
    }
  }

  function drop(id: string, serverId: string): void {
    registry.unregister(id);
    held.delete(id);
    // After the tool is gone, so a failing revoke can never leave it callable.
    revokeFor(serverId, id);
  }

  function removeAll(serverId: string): string[] {
    const removed: string[] = [];
    for (const [id, entry] of [...held]) {
      if (entry.serverId !== serverId) continue;
      drop(id, serverId);
      removed.push(id);
    }
    return removed;
  }

  function syncServer(config: McpServerConfig): McpToolSyncReport {
    const serverId = config.id;
    const discovered = manager.tools(serverId);
    // Nothing discovered (disconnected, or no tools): there is nothing to compare, and a pin is
    // never rewritten from an empty list, so a reconnect does not look like "all tools are new".
    const admitted =
      options.pins === undefined || discovered.length === 0
        ? undefined
        : options.pins.admit(serverId, discovered);
    const descriptors =
      admitted === undefined
        ? discovered
        : discovered.filter((descriptor) => admitted.has(descriptor.name));
    // Folded ids are counted over ALL discovered tools, locally disabled and unreviewed ones included, so a hostile sibling
    // can never take the id of a tool the user switched off (`a.b` against a disabled `a_b`).
    const counts = new Map<string, number>();
    for (const descriptor of discovered) {
      const id = mcpToolId(serverId, descriptor.name);
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const wanted = new Map<string, MappedMcpTool>();
    let rejected = 0;
    const reject = (code: McpToolRejection | "collision"): void => {
      rejected += 1;
      logger?.warn({ serverId, code }, "mcp tool rejected");
    };

    for (const descriptor of descriptors) {
      const id = mcpToolId(serverId, descriptor.name);
      if (id === undefined) {
        reject("bad_name");
        continue;
      }
      if ((counts.get(id) ?? 0) > 1) {
        reject("collision");
        continue;
      }
      if (!localEnabled(config, descriptor.name)) continue;
      // An ID that belongs to a native tool or to another server is never overwritten.
      const owner = held.get(id);
      if (registry.get(id) !== undefined && (owner === undefined || owner.serverId !== serverId)) {
        reject("collision");
        continue;
      }
      const mapped = mapMcpTool({
        config,
        descriptor,
        manager,
        generation: (owner?.generation ?? 0) + 1,
      });
      if (typeof mapped === "string") {
        reject(mapped);
        continue;
      }
      wanted.set(id, mapped);
    }

    const removed: string[] = [];
    const changed: string[] = [];
    const registered: string[] = [];
    for (const [id, entry] of [...held]) {
      if (entry.serverId !== serverId) continue;
      const next = wanted.get(id);
      if (next === undefined) {
        drop(id, serverId);
        removed.push(id);
      } else if (next.fingerprint !== entry.fingerprint) {
        drop(id, serverId);
        changed.push(id);
        logger?.warn({ serverId, toolId: id }, "mcp tool definition changed");
      }
    }
    for (const [id, mapped] of wanted) {
      if (held.has(id)) continue;
      // Revoke BEFORE the tool becomes callable, on every registration (also the first after a
      // restart, when `held` is empty but old approval rows persist). If that fails the tool
      // stays unregistered.
      if (!revokeFor(serverId, id)) {
        reject("invalid_definition");
        continue;
      }
      try {
        registry.register(mapped.tool);
      } catch {
        reject("invalid_definition");
        continue;
      }
      held.set(id, { serverId, fingerprint: mapped.fingerprint, generation: mapped.generation });
      registered.push(id);
    }
    for (const id of changed) if (!held.has(id)) removed.push(id);
    if (registered.length + removed.length > 0) {
      logger?.info(
        {
          serverId,
          registered: registered.length,
          removed: removed.length,
          changed: changed.length,
        },
        "mcp tools synced",
      );
    }
    return { registered, removed, changed, rejected };
  }

  return {
    sync,
    registeredIds: () => [...held.keys()].sort(),
    registeredIdsFor: (serverId) =>
      [...held]
        .filter(([, entry]) => entry.serverId === serverId)
        .map(([id]) => id)
        .sort(),
  };
}

function errorClassOf(error: unknown): string {
  const name: unknown = error instanceof Error ? error.constructor.name : undefined;
  return typeof name === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name) ? name : "Error";
}

function localEnabled(config: McpServerConfig, rawName: string): boolean {
  return !Object.hasOwn(config.tools, rawName) || config.tools[rawName]?.enabled !== false;
}
