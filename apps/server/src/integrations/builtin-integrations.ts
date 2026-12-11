import { createBraveSearchProvider, WebSearchError } from "@anton/integration-web-search";
import type { SearchProvider } from "@anton/integration-web-search";
import type { Clock, Permission, ScopedSyncCursors } from "@anton/domain";
import { createIntegration, createToolSet, integrationErrorCodeOf } from "@anton/tool-registry";
import type {
  Integration,
  IntegrationErrorCode,
  IntegrationHealthBody,
  IntegrationLogger,
  IntegrationTools,
  ToolRegistry,
} from "@anton/tool-registry";
import { z } from "zod";
import type { MemoryService } from "../memory/index.js";
import { obsidianToolDefinitions } from "../tools/obsidian-tools.js";
import { createWebSearchTool, WEB_SEARCH_TOOL_ID } from "../tools/web-search.js";

export const NATIVE_INTEGRATION_ID = "native";
export const OBSIDIAN_INTEGRATION_ID = "obsidian";
export const WEB_SEARCH_INTEGRATION_ID = "web_search";
/** Discovery plumbing, not an integration: the model needs it to find any other tool. */
export const SEARCH_TOOLS_ID = "search_tools";
const OBSIDIAN_TOOL_PREFIX = "obsidian.";
const HOME_ASSISTANT_TOOL_PREFIX = "homeassistant.";

export interface BuiltinIntegrationDeps {
  readonly clock: Clock;
  readonly cursors?: ScopedSyncCursors;
  /** Failure class and closed code only (ADR-0056). */
  readonly logger?: IntegrationLogger;
  /** Bound on one start, stop or probe. Injectable for tests. */
  readonly operationTimeoutMs?: number;
}

function withCursors(deps: BuiltinIntegrationDeps): {
  cursors?: ScopedSyncCursors;
  logger?: IntegrationLogger;
  operationTimeoutMs?: number;
} {
  return {
    ...(deps.cursors === undefined ? {} : { cursors: deps.cursors }),
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    ...(deps.operationTimeoutMs === undefined
      ? {}
      : { operationTimeoutMs: deps.operationTimeoutMs }),
  };
}

/**
 * A remote 401 or 403 hides `web.search` for this long, then the tool is offered again and the
 * next call re-evaluates. Fails closed, and a wrong key cannot hide the tool until a restart.
 */
export const AUTH_FAILURE_DECAY_MS = 5 * 60_000;

// --- Native ---------------------------------------------------------------------------------

/** The permissions the built-in group's tools use: memory records and schedules (ADR-0034, 0053). */
const NATIVE_PERMISSIONS: readonly Permission[] = ["memory.read", "memory.write", "schedule.write"];

/**
 * Whether a registered native tool belongs to the built-in group: every native tool no other
 * integration claims (the memory and schedule tools are registered by their own services).
 */
export function isBuiltinNativeTool(id: string): boolean {
  return (
    id !== SEARCH_TOOLS_ID &&
    id !== WEB_SEARCH_TOOL_ID &&
    !id.startsWith(OBSIDIAN_TOOL_PREFIX) &&
    !id.startsWith(HOME_ASSISTANT_TOOL_PREFIX)
  );
}

/**
 * The built-in tools as an integration (P7-06). It owns every native tool in `registry` that no
 * other integration claims (`system.get_time`, the memory and schedule tools, the dev-only
 * `system.echo`). `createNativeToolRegistry` is the one place that registers them and decides
 * whether the dev-only tools exist (ADR-0026), so nothing is registered here. Nothing runs in the
 * background, so start and stop only change the lifecycle state.
 */
export function createNativeIntegration(
  deps: BuiltinIntegrationDeps & { readonly registry: ToolRegistry },
): Integration {
  const tools: IntegrationTools = {
    register: () => undefined,
    ids: () =>
      deps.registry
        .list()
        .filter((tool) => tool.source === "native" && isBuiltinNativeTool(tool.id))
        .map((tool) => tool.id),
  };
  return createIntegration({
    id: NATIVE_INTEGRATION_ID,
    displayName: "Built-in tools",
    configSchema: z.strictObject({}),
    config: {},
    clock: deps.clock,
    ...withCursors(deps),
    build: () => ({ tools, permissions: NATIVE_PERMISSIONS }),
  });
}

// --- Obsidian -------------------------------------------------------------------------------

const obsidianConfigSchema = z.strictObject({
  /** The vault watcher is on. The vault path itself is never part of this config. */
  watch: z.boolean(),
});

export interface ObsidianIntegrationDeps extends BuiltinIntegrationDeps {
  /** Undefined when no vault is configured or it could not be opened: the integration has no tools. */
  readonly memory: MemoryService | undefined;
  readonly watch: boolean;
}

/**
 * The vault tools and the vault watcher as an integration (P7-06). Stop pauses the watcher and
 * keeps the index and every note; start resumes (catch-up scan, then watching). Notes are never
 * touched by either.
 */
export function createObsidianIntegration(deps: ObsidianIntegrationDeps): Integration {
  const { memory } = deps;
  return createIntegration({
    id: OBSIDIAN_INTEGRATION_ID,
    displayName: "Obsidian",
    configSchema: obsidianConfigSchema,
    config: { watch: deps.watch },
    clock: deps.clock,
    ...withCursors(deps),
    build: () => {
      if (memory === undefined) {
        return { tools: createToolSet([]), permissions: [] };
      }
      return {
        // `files.write` appears only on `obsidian.create`, which exists with both write switches.
        permissions: [
          "memory.read",
          ...(memory.createNote === undefined ? [] : (["files.write"] as const)),
        ],
        tools: createToolSet(obsidianToolDefinitions(memory)),
        start: () => memory.start(),
        stop: () => memory.pause(),
        health: (): IntegrationHealthBody => {
          const watcher = memory.status().watcher;
          const detail = {
            state: watcher,
            circuit: null,
            inFlightCalls: null,
            failedAttempts: null,
          };
          return watcher === "degraded"
            ? { status: "degraded", errorCode: "watcher_degraded", detail }
            : { status: "ok", errorCode: null, detail };
        },
      };
    },
  });
}

// --- Web search -----------------------------------------------------------------------------

const KEY_PATTERN = /^[\x21-\x7e]{8,200}$/;
const webSearchConfigSchema = z.strictObject({
  /** The Brave key. Never echoed by a validation error and never part of health. */
  apiKey: z.string().regex(KEY_PATTERN),
});

const WEB_SEARCH_CODES: readonly IntegrationErrorCode[] = [
  "auth_failed",
  "rate_limited",
  "unavailable",
  "timeout",
  "bad_response",
];

export interface WebSearchIntegrationDeps extends BuiltinIntegrationDeps {
  readonly apiKey: string;
  /** Replaces the Brave client. Tests pass a fake: nothing here touches the network. */
  readonly provider?: SearchProvider;
}

/**
 * `web.search` as an integration (P7-06). The provider is wrapped so health reflects the last
 * real call: an auth failure is `error` (and the tool is not offered), a rate limit, outage or
 * timeout is `degraded` (still offered, the next call may work), and a good call clears it.
 */
export function createWebSearchIntegration(deps: WebSearchIntegrationDeps): Integration {
  return createIntegration({
    id: WEB_SEARCH_INTEGRATION_ID,
    displayName: "Web search (Brave)",
    configSchema: webSearchConfigSchema,
    config: { apiKey: deps.apiKey },
    clock: deps.clock,
    ...withCursors(deps),
    build: ({ apiKey }) => {
      const inner = deps.provider ?? createBraveSearchProvider({ apiKey });
      let inFlight = 0;
      let lastError: IntegrationErrorCode | null = null;
      let lastErrorAt = 0;
      const provider: SearchProvider = {
        search: async (request) => {
          inFlight += 1;
          try {
            const results = await inner.search(request);
            lastError = null;
            return results;
          } catch (error) {
            lastErrorAt = deps.clock.now().getTime();
            lastError =
              error instanceof WebSearchError
                ? integrationErrorCodeOf(error, "unavailable")
                : "internal_error";
            throw error;
          } finally {
            inFlight -= 1;
          }
        },
      };
      return {
        permissions: ["browser.read"],
        tools: createToolSet([createWebSearchTool({ provider })]),
        // A fresh start forgets the last failure (disable and enable resets it).
        start: () => {
          lastError = null;
        },
        health: (): IntegrationHealthBody => {
          if (
            lastError === "auth_failed" &&
            deps.clock.now().getTime() - lastErrorAt >= AUTH_FAILURE_DECAY_MS
          ) {
            lastError = null;
          }
          const detail = {
            state: "ready",
            circuit: null,
            inFlightCalls: inFlight,
            failedAttempts: null,
          };
          if (lastError === null) return { status: "ok", errorCode: null, detail };
          const known = WEB_SEARCH_CODES.includes(lastError) ? lastError : "internal_error";
          return {
            status: known === "auth_failed" ? "error" : "degraded",
            errorCode: known,
            detail,
          };
        },
      };
    },
  });
}
