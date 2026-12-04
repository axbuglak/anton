import type { Permission } from "@anton/domain";
import { validateToolMetadata } from "@anton/tool-registry";
import type {
  DefinedTool,
  ToolCatalog,
  ToolInputResult,
  ValidatedInput,
} from "@anton/tool-registry";
import { listEligibleTools } from "./eligibility.js";
import type { DiscoveryStore } from "./discovery-store.js";
import { expandQueryTerms } from "./query-terms.js";
import type { ToolDiscoveryConfig } from "./types.js";

/** Longest description returned per found tool. */
export const SEARCH_RESULT_DESCRIPTION_CHARS = 200;
/** Most tools one search returns. */
export const MAX_SEARCH_RESULTS = 5;

const MAX_QUERY_LENGTH = 200;
const SEARCH_TIMEOUT_MS = 2000;

const INPUT_SCHEMA = {
  type: "object",
  properties: { query: { type: "string", minLength: 1, maxLength: MAX_QUERY_LENGTH } },
  required: ["query"],
  additionalProperties: false,
} as const;

export interface SearchToolsToolDeps {
  readonly catalog: Pick<ToolCatalog, "list" | "search">;
  readonly store: DiscoveryStore;
  readonly config: ToolDiscoveryConfig;
  /**
   * Captured once at construction. The composition root passes the same set to the executor,
   * selector and loop, so they agree. TODO(P5): replace this capture with a per-run source,
   * since grants will then differ between runs.
   */
  readonly grantedPermissions: ReadonlySet<Permission>;
}

type ParsedQuery = { readonly query: string };

/** Cuts on code points, so an emoji or other astral character is never split. */
function cutDescription(description: string): string {
  return Array.from(description).slice(0, SEARCH_RESULT_DESCRIPTION_CHARS).join("");
}

function failure(path: string, message: string): ToolInputResult {
  return { ok: false, issues: [{ path, message }] };
}

/**
 * Hand-written strict parser: agent-runtime does not depend on zod, so this tool is built from
 * `validateToolMetadata` like the executor test tools. Extra keys and wrong types are rejected.
 */
function parseQuery(raw: unknown, validated: WeakSet<object>): ToolInputResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return failure("", "Expected an object.");
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "query")) {
    return failure("", "Unexpected property.");
  }
  const query = record["query"];
  if (typeof query !== "string") return failure("query", "Expected string.");
  if (query.length < 1) return failure("query", "Too small, the minimum is 1.");
  if (query.length > MAX_QUERY_LENGTH) {
    return failure("query", `Too big, the maximum is ${String(MAX_QUERY_LENGTH)}.`);
  }
  const parsed: ParsedQuery = Object.freeze({ query });
  validated.add(parsed);
  // The documented cast: the brand only says "came out of parseInput".
  return { ok: true, value: parsed as unknown as ValidatedInput };
}

/**
 * Tool `search_tools` (risk low, no permissions): input `{ query: string 1..200 }` (strict),
 * output `{ tools: [{ id, description }] }`. Searches enabled, permitted tools only.
 */
export function createSearchToolsTool(deps: SearchToolsToolDeps): DefinedTool {
  const { catalog, store, config, grantedPermissions } = deps;
  const validatedByThisTool = new WeakSet<object>();
  const metadata = validateToolMetadata({
    id: config.searchToolId,
    description:
      "Find more tools by keyword. Give a few words about what you need to do, such as " +
      "'notes' or 'web search'. Matching tools become available on your next step.",
    inputSchema: INPUT_SCHEMA,
    risk: "low",
    permissions: [],
    timeoutMs: SEARCH_TIMEOUT_MS,
    enabled: true,
    source: "native",
    keywords: ["tools", "discover", "find"],
  });

  function search(query: string): { tools: { id: string; description: string }[] } {
    const terms = expandQueryTerms(query);
    if (terms.length === 0) return { tools: [] };
    const eligibleIds = new Set(
      listEligibleTools(catalog, grantedPermissions, config).map((tool) => tool.id),
    );
    // Only tools that can still fit under the cap are promised: the essentials and this tool
    // itself take their slots first. A cap of 1 therefore means search_tools only.
    const freeSlots = Math.max(0, config.maxOffered - config.essentialToolIds.length - 1);
    const limit = Math.min(MAX_SEARCH_RESULTS, freeSlots);
    if (limit === 0) return { tools: [] };
    const skipped = new Set([config.searchToolId, ...config.essentialToolIds]);
    const hits = catalog
      .search({ text: terms.join(" "), enabledOnly: true, grantedPermissions })
      .map((hit) => hit.metadata)
      .filter((tool) => eligibleIds.has(tool.id) && !skipped.has(tool.id))
      .slice(0, limit);
    return {
      tools: hits.map((tool) => ({ id: tool.id, description: cutDescription(tool.description) })),
    };
  }

  return {
    metadata,
    implementation: {
      parseInput: (raw) => parseQuery(raw, validatedByThisTool),
      execute(input, context) {
        if (!validatedByThisTool.has(input)) {
          return Promise.reject(new Error("search_tools received unvalidated input"));
        }
        const result = search((input as unknown as ParsedQuery).query);
        store.record(
          context.runId,
          result.tools.map((tool) => tool.id),
        );
        return Promise.resolve(result);
      },
    },
  };
}
