import type { Permission } from "@anton/domain";
import { MAX_TOOLS } from "./limits.js";
import { scoreTool, tokenize } from "./search-ranking.js";
import type {
  ModelFacingTool,
  ModelToolFilter,
  ResolvedTool,
  ToolFilter,
  ToolRegistry,
  ToolSearchHit,
  ToolSearchQuery,
} from "./tool-catalog.js";
import { ToolRegistryError } from "./tool-errors.js";
import type { DefinedTool, ToolImplementation } from "./tool-implementation.js";
import { validateToolMetadata } from "./tool-metadata.js";
import type { ToolMetadata } from "./tool-metadata.js";

const NO_MATCH_SCORE = 0;
const EMPTY_LIST: readonly ModelFacingTool[] = Object.freeze([]);

/**
 * One registered tool. `enabled` is the only mutable part and lives here, not in the metadata,
 * so a metadata object a caller already holds can never change under them. Both frozen variants
 * are built once at registration and share every nested value (schema, permissions, keywords),
 * which `validateToolMetadata` already deep-froze. A read just picks the variant for the
 * current flag, so there is no snapshot that goes stale.
 */
interface RegisteredTool {
  readonly implementation: ToolImplementation;
  readonly whenEnabled: ToolMetadata;
  readonly whenDisabled: ToolMetadata;
  enabled: boolean;
}

function currentMetadata(entry: RegisteredTool): ToolMetadata {
  return entry.enabled ? entry.whenEnabled : entry.whenDisabled;
}

/** Plain code-unit order. Never localeCompare: the result must not depend on the locale. */
function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function hasAllPermissions(
  required: readonly Permission[],
  granted: ReadonlySet<Permission> | undefined,
): boolean {
  if (granted === undefined) return true;
  return required.every((permission) => granted.has(permission));
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesFilter(metadata: ToolMetadata, filter: ToolFilter): boolean {
  if (filter.enabledOnly === true && !metadata.enabled) return false;
  if (filter.category !== undefined && metadata.category !== filter.category) return false;
  return hasAllPermissions(metadata.permissions, filter.grantedPermissions);
}

/**
 * The registry keeps its own frozen pair of functions, bound to the originals, so a caller that
 * mutates its implementation object after registration cannot change what `resolve` hands out.
 * Reads each member once. Returns undefined when either function is missing.
 */
function snapshotImplementation(tool: unknown): ToolImplementation | undefined {
  if (!isRecord(tool)) return undefined;
  const implementation = tool["implementation"];
  if (!isRecord(implementation)) return undefined;
  const parseInput = implementation["parseInput"];
  const execute = implementation["execute"];
  if (typeof parseInput !== "function" || typeof execute !== "function") return undefined;
  return Object.freeze({
    parseInput: parseInput.bind(implementation) as ToolImplementation["parseInput"],
    execute: execute.bind(implementation) as ToolImplementation["execute"],
  });
}

/**
 * `limit` is a clamp, not a validation error: undefined and Infinity mean no limit, a fraction
 * is rounded down, and NaN or a value below 1 gives no hits (fail closed).
 */
function applyLimit<T>(items: readonly T[], limit: number | undefined): readonly T[] {
  if (limit === undefined) return items;
  if (Number.isNaN(limit) || limit < 1) return [];
  return items.slice(0, Math.floor(limit));
}

function toModelFacingTool(metadata: ToolMetadata): ModelFacingTool {
  return Object.freeze({
    name: metadata.id,
    description: metadata.description,
    inputSchema: metadata.inputSchema,
  });
}

/** In-memory registry. Rejects duplicate IDs and registrations past MAX_TOOLS. */
export function createToolRegistry(): ToolRegistry {
  // A Map, not an object: IDs such as "__proto__" or "constructor" stay plain keys.
  const tools = new Map<string, RegisteredTool>();
  // An enabled flag the application set with setEnabled survives unregister and register of the
  // same ID (an MCP tool that went away and came back keeps being switched off).
  const flagged = new Map<string, boolean>();

  /** Registration order. Callers that need an order sort it themselves. */
  function matchingMetadata(filter: ToolFilter): ToolMetadata[] {
    return [...tools.values()]
      .map(currentMetadata)
      .filter((metadata) => matchesFilter(metadata, filter));
  }

  function filteredMetadata(filter: ToolFilter): ToolMetadata[] {
    return matchingMetadata(filter).sort((left, right) => compareIds(left.id, right.id));
  }

  function register(tool: DefinedTool): void {
    const implementation = snapshotImplementation(tool);
    if (implementation === undefined) throw new ToolRegistryError("invalid_tool_definition");
    // The same validation as for hand-built or MCP metadata, so no path skips it.
    const metadata = validateToolMetadata(tool.metadata);
    if (tools.has(metadata.id)) throw new ToolRegistryError("duplicate_tool_id");
    if (tools.size >= MAX_TOOLS) throw new ToolRegistryError("registry_full");
    tools.set(metadata.id, {
      implementation,
      whenEnabled: Object.freeze({ ...metadata, enabled: true }),
      whenDisabled: Object.freeze({ ...metadata, enabled: false }),
      enabled: flagged.get(metadata.id) ?? metadata.enabled,
    });
  }

  function setEnabled(id: string, enabled: boolean): void {
    // A string such as "false" is truthy: only a real boolean may flip the flag.
    if (typeof enabled !== "boolean") throw new ToolRegistryError("invalid_tool_definition");
    const entry = tools.get(id);
    if (entry === undefined) throw new ToolRegistryError("unknown_tool");
    entry.enabled = enabled;
    flagged.set(id, enabled);
  }

  function setEnabledPreference(id: string, enabled: boolean): void {
    if (typeof enabled !== "boolean") throw new ToolRegistryError("invalid_tool_definition");
    const entry = tools.get(id);
    if (entry !== undefined) entry.enabled = enabled;
    flagged.set(id, enabled);
  }

  function unregister(id: string): boolean {
    const entry = tools.get(id);
    if (entry === undefined) return false;
    // Only a dynamic provider's tools can go: a native tool stays for the process lifetime.
    if (entry.whenEnabled.source === "native")
      throw new ToolRegistryError("invalid_tool_definition");
    return tools.delete(id);
  }

  function get(id: string): ToolMetadata | undefined {
    const entry = tools.get(id);
    return entry === undefined ? undefined : currentMetadata(entry);
  }

  function resolve(id: string): ResolvedTool | undefined {
    const entry = tools.get(id);
    if (entry === undefined) return undefined;
    return Object.freeze({
      metadata: currentMetadata(entry),
      implementation: entry.implementation,
    });
  }

  function list(filter: ToolFilter = {}): readonly ToolMetadata[] {
    return Object.freeze(filteredMetadata(filter));
  }

  function search(query: ToolSearchQuery): readonly ToolSearchHit[] {
    const terms = tokenize(query.text ?? "");
    if (terms.length === 0) {
      const all = filteredMetadata(query).map((metadata) =>
        Object.freeze({ metadata, score: NO_MATCH_SCORE }),
      );
      return Object.freeze(applyLimit(all, query.limit));
    }
    // Unsorted on purpose: the comparator below is the only thing that orders the hits.
    const hits = matchingMetadata(query)
      .map((metadata) => ({ metadata, score: scoreTool(metadata, terms) }))
      .filter((hit) => hit.score > NO_MATCH_SCORE)
      .sort(
        (left, right) =>
          right.score - left.score || compareIds(left.metadata.id, right.metadata.id),
      )
      .map((hit) => Object.freeze(hit));
    return Object.freeze(applyLimit(hits, query.limit));
  }

  function listForModel(filter: ModelToolFilter): readonly ModelFacingTool[] {
    // Default deny, also for a JS caller that skips the type check: no real Set means nothing.
    const granted = isRecord(filter) ? filter["grantedPermissions"] : undefined;
    if (!(granted instanceof Set)) return EMPTY_LIST;
    const ids =
      isRecord(filter) && Array.isArray(filter["ids"]) ? (filter["ids"] as string[]) : undefined;
    const allowed = ids === undefined ? undefined : new Set(ids);
    const visible = filteredMetadata({
      enabledOnly: true,
      grantedPermissions: granted as ReadonlySet<Permission>,
    }).filter((metadata) => allowed === undefined || allowed.has(metadata.id));
    return Object.freeze(visible.map(toModelFacingTool));
  }

  return {
    register,
    setEnabled,
    setEnabledPreference,
    unregister,
    get,
    resolve,
    list,
    search,
    listForModel,
  };
}
