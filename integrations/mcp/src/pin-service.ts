import type { IntegrationPinDecision, McpPinStore, McpServerPin } from "@anton/domain";
import type { McpServerConfig } from "./config.js";
import type { McpToolDescriptor } from "./connection.js";
import { McpError } from "./mcp-error.js";
import type { McpLogger } from "./manager.js";
import { evaluatePin, factsOf, identityHashOf } from "./pinning.js";
import type { PinChanges } from "./pinning.js";
import { mcpToolId } from "./tool-id.js";

export interface McpPinReviewView {
  readonly serverId: string;
  /** The hash the decision must echo: it changes whenever any tool name or definition changes. */
  readonly toolListHash: string;
  readonly updatedAt: string;
  readonly tools: readonly {
    readonly name: string;
    /** The hash of the definition the user looked at. A decision must echo it. */
    readonly definitionHash: string;
    readonly status: "approved" | "needs_review" | "rejected";
    readonly suspiciousCodes: readonly string[];
  }[];
}

/** What the user reviewed. A decision on anything else is refused with `stale_review`. */
export interface McpPinDecision {
  readonly toolListHash: string;
  /**
   * The tools the decision applies to, each with the definition hash that was reviewed. Omitted:
   * every tool waiting for review that is NOT flagged (a bulk decision never covers a flagged
   * tool: it must be named).
   */
  readonly tools?: readonly { readonly name: string; readonly definitionHash: string }[];
}

export interface McpPinService {
  /**
   * Compares what a connected server offers now with its stored pin, stores the result and returns
   * the raw tool names that may be offered. Throws if the store fails: the caller must then offer
   * nothing (fail closed).
   */
  admit(serverId: string, descriptors: readonly McpToolDescriptor[]): ReadonlySet<string>;
  /**
   * Approves tools waiting for review, bound to the reviewed hashes. Throws
   * `McpError("stale_review")` when the pin changed since `review()` (or a named tool's hash does
   * not match), and changes nothing. Returns how many tools changed.
   */
  approvePin(serverId: string, decision: McpPinDecision): number;
  /** Same binding as `approvePin`: the tools become rejected until their definition changes. */
  rejectPin(serverId: string, decision: McpPinDecision): number;
  /**
   * Withdraws an approval: an approved (or waiting) tool becomes rejected, so the provider
   * unregisters it and revokes its open approvals. Needs no hash: it only removes trust.
   * Throws `McpError("unknown_tool")` when the pin has no such tool. Returns 1, or 0 if already rejected.
   */
  revokePin(serverId: string, toolName: string): number;
  /** What the user must decide. Names, hashes and codes only: no description or schema. */
  review(serverId: string): McpPinReviewView | undefined;
  /** Removes pins of servers no longer in the config. Returns how many were removed. */
  pruneUnconfigured(): number;
  /** Called after a decision changed what may be offered. */
  onDecision(listener: (serverId: string) => void): () => void;
}

/** What a decision records. Ids, a hash and a count: never a tool's text. */
export interface McpPinDecisionRecord {
  readonly serverId: string;
  readonly decision: IntegrationPinDecision;
  /** The tool-list hash the user reviewed. */
  readonly toolListHash: string;
  readonly toolCount: number;
}

export interface McpPinServiceOptions {
  readonly store: McpPinStore;
  /**
   * Called INSIDE the transaction that stores a decision, after the write. If it throws, the
   * decision is rolled back (fail closed): the audit row of ADR-0047 lives here.
   */
  readonly recordDecision?: (record: McpPinDecisionRecord) => void;
  readonly servers: readonly McpServerConfig[];
  readonly clock: { now(): Date };
  readonly logger?: McpLogger;
}

/**
 * Pin state for MCP servers (ADR-0046): the policy lives in `evaluatePin`, this adds the store,
 * the user's decisions and logging by closed code (never description text).
 */
export function createMcpPinService(options: McpPinServiceOptions): McpPinService {
  const { store, logger } = options;
  const configs = new Map(options.servers.map((server) => [server.id, server]));
  const listeners: ((serverId: string) => void)[] = [];
  const nowIso = (): string => options.clock.now().toISOString();

  function configOf(serverId: string): McpServerConfig {
    const config = configs.get(serverId);
    if (config === undefined) throw new Error("unknown MCP server");
    return config;
  }

  function logChanges(serverId: string, changes: PinChanges): void {
    if (changes.unchanged) return;
    const counts = {
      serverId,
      firstSight: changes.firstSight,
      identityChanged: changes.identityChanged,
      newTools: changes.newTools.length,
      changedTools: changes.changedTools.length,
      removedTools: changes.removedTools.length,
      flaggedTools: changes.flaggedTools.length,
    };
    logger?.warn(counts, "mcp pin updated");
  }

  function logFlagged(serverId: string, pin: McpServerPin): void {
    for (const tool of pin.tools) {
      if (tool.suspiciousCodes.length === 0) continue;
      // The sanitized tool id and closed codes: never the text that triggered the flag.
      logger?.warn(
        {
          serverId,
          toolId: mcpToolId(serverId, tool.name),
          codes: tool.suspiciousCodes,
          code: "mcp_suspicious_tool",
        },
        "mcp tool flagged as suspicious",
      );
    }
  }

  function commit(
    serverId: string,
    pin: McpServerPin,
    tools: McpServerPin["tools"],
    n: number,
    decision: IntegrationPinDecision,
  ): number {
    if (n === 0) return 0;
    // Compare-and-swap on the tool-list hash: a discovery that landed in between wins.
    const outcome = store.save(
      { ...pin, tools, updatedAt: nowIso() },
      {
        expectedToolListHash: pin.toolListHash,
        inTransaction: () => {
          options.recordDecision?.({
            serverId,
            decision,
            toolListHash: pin.toolListHash,
            toolCount: n,
          });
        },
      },
    );
    if (outcome === "stale") throw new McpError("stale_review", "The review is out of date");
    logger?.info({ serverId, decision, tools: n }, "mcp pin decision");
    for (const listener of [...listeners]) {
      try {
        listener(serverId);
      } catch {
        logger?.warn({ serverId }, "mcp pin listener failed");
      }
    }
    return n;
  }

  function decide(serverId: string, request: McpPinDecision, to: "approved" | "rejected"): number {
    configOf(serverId);
    const pin = store.get(serverId);
    if (pin === undefined) return 0;
    if (pin.toolListHash !== request.toolListHash) {
      throw new McpError("stale_review", "The review is out of date");
    }
    const named = new Map<string, string>();
    for (const tool of request.tools ?? []) named.set(tool.name, tool.definitionHash);
    for (const [name, hash] of named) {
      const current = pin.tools.find((tool) => tool.name === name);
      if (current === undefined || current.definitionHash !== hash) {
        throw new McpError("stale_review", "The review is out of date");
      }
    }
    let changed = 0;
    const tools = pin.tools.map((tool) => {
      if (tool.status !== "needs_review") return tool;
      const selected =
        request.tools === undefined ? tool.suspiciousCodes.length === 0 : named.has(tool.name);
      if (!selected) return tool;
      changed += 1;
      return { ...tool, status: to };
    });
    return commit(serverId, pin, tools, changed, to);
  }

  return {
    admit(serverId, descriptors) {
      const config = configOf(serverId);
      // A duplicated raw name is dropped from the pin: the provider refuses it as a collision.
      const counts = new Map<string, number>();
      for (const descriptor of descriptors) {
        counts.set(descriptor.name, (counts.get(descriptor.name) ?? 0) + 1);
      }
      const unique = descriptors.filter((descriptor) => counts.get(descriptor.name) === 1);
      const previous = store.get(serverId);
      const evaluation = evaluatePin({
        serverId,
        previous,
        identityHash: identityHashOf(config),
        tools: unique.map(factsOf),
        autoPin: config.autoPin,
        now: nowIso(),
      });
      if (!evaluation.changes.unchanged) {
        store.save(evaluation.pin);
        logChanges(serverId, evaluation.changes);
        logFlagged(serverId, evaluation.pin);
      }
      return evaluation.approvedNames;
    },

    approvePin: (serverId, request) => decide(serverId, request, "approved"),
    rejectPin: (serverId, request) => decide(serverId, request, "rejected"),

    revokePin(serverId, toolName) {
      configOf(serverId);
      const pin = store.get(serverId);
      const target = pin?.tools.find((tool) => tool.name === toolName);
      if (pin === undefined || target === undefined) {
        throw new McpError("unknown_tool", "The server has no such tool");
      }
      if (target.status === "rejected") return 0;
      const tools = pin.tools.map((tool) =>
        tool.name === toolName ? { ...tool, status: "rejected" as const } : tool,
      );
      return commit(serverId, pin, tools, 1, "revoked");
    },

    review(serverId) {
      configOf(serverId);
      const pin = store.get(serverId);
      if (pin === undefined) return undefined;
      return {
        serverId,
        toolListHash: pin.toolListHash,
        updatedAt: pin.updatedAt,
        tools: pin.tools.map((tool) => ({
          name: tool.name,
          definitionHash: tool.definitionHash,
          status: tool.status,
          suspiciousCodes: tool.suspiciousCodes,
        })),
      };
    },

    pruneUnconfigured() {
      let removed = 0;
      for (const id of store.listServerIds()) {
        if (configs.has(id)) continue;
        store.remove(id);
        removed += 1;
      }
      if (removed > 0) logger?.info({ removed }, "mcp pins pruned");
      return removed;
    },

    onDecision(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
}
