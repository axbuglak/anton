import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { WebSearchError } from "@anton/integration-web-search";
import type { SearchProvider } from "@anton/integration-web-search";
import {
  McpError,
  createMcpClientManager,
  createMcpServerIntegration,
  createMcpToolProvider,
  parseMcpConfig,
} from "@anton/integration-mcp";
import type { McpConnection } from "@anton/integration-mcp";
import {
  createIntegration,
  createToolRegistry,
  createToolSet,
  runIntegrationContractTests,
} from "@anton/tool-registry";
import type { IntegrationContractHarness, IntegrationFixture } from "@anton/tool-registry";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLogger } from "../logging/create-logger.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { createMemoryService } from "../memory/create-memory-service.js";
import {
  createNativeIntegration,
  createObsidianIntegration,
  createWebSearchIntegration,
} from "./builtin-integrations.js";

// Every integration of the server runs the same suite (P7-06, ADR-0056), each over a fake of its
// external API: a fake search provider, a fake MCP connection, a generated vault.

const NOW = new Date("2026-12-11T10:00:00.000Z");
const clock = { now: () => NOW };
const KEY = "BSA-contract-key-0123456789";

// --- Native ---------------------------------------------------------------------------------

const nativeHarness: IntegrationContractHarness = {
  create: () => buildNative(),
  createWithConfig: () => buildNative(),
  invalidConfigs: [{ config: { unexpected: "canary-native-0" }, canary: "canary-native-0" }],
  secrets: [KEY],
  mockedApi: {
    description: "get_time answers from the injected clock",
    run: async (fixture) => {
      const tool = fixture.registry.resolve("system.get_time");
      expect(tool).toBeDefined();
      const parsed = tool?.implementation.parseInput({});
      if (parsed === undefined || !parsed.ok) throw new Error("input rejected");
      const result = await tool?.implementation.execute(parsed.value, {
        runId: "run_1",
        conversationId: "conv_1",
        signal: new AbortController().signal,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        clock,
      });
      expect(JSON.stringify(result)).toContain("2026-12-11");
    },
  },
};

function buildNative(): Promise<IntegrationFixture> {
  // The real native registry, so the suite checks the real tools (get_time, echo in development).
  const registry = createNativeToolRegistry("development", { includeDevTools: true });
  return Promise.resolve({
    integration: createNativeIntegration({ clock, registry }),
    registry,
    openResources: () => 0,
    dispose: () => Promise.resolve(),
  });
}

// --- Web search -----------------------------------------------------------------------------

function fakeSearch(failWith?: WebSearchError["code"]): SearchProvider {
  return {
    search: () =>
      failWith === undefined
        ? Promise.resolve([
            { title: "T", url: "https://example.com", snippet: "S", domain: "example.com" },
          ])
        : Promise.reject(new WebSearchError(failWith, "fixed")),
  };
}

function buildWebSearch(
  config: unknown,
  failWith?: WebSearchError["code"],
): Promise<IntegrationFixture> {
  const registry = createToolRegistry();
  const apiKey =
    typeof config === "object" && config !== null && "apiKey" in config
      ? String(config.apiKey)
      : KEY;
  const integration = createWebSearchIntegration({
    apiKey,
    clock,
    provider: fakeSearch(failWith),
  });
  return Promise.resolve({
    integration,
    registry,
    openResources: () => 0,
    dispose: () => Promise.resolve(),
  });
}

const webSearchHarness: IntegrationContractHarness = {
  create: () => buildWebSearch({ apiKey: KEY }),
  createWithConfig: (config) => buildWebSearch(config),
  invalidConfigs: [
    { config: { apiKey: "short" }, canary: "short" },
    { config: { apiKey: "has space in the key canary-77" }, canary: "canary-77" },
  ],
  secrets: [KEY],
  mockedApi: {
    description: "web.search returns the canned hit from the fake provider",
    run: async (fixture) => {
      const tool = fixture.registry.resolve("web.search");
      const parsed = tool?.implementation.parseInput({ query: "anton" });
      if (parsed === undefined || !parsed.ok) throw new Error("input rejected");
      const result = await tool?.implementation.execute(parsed.value, {
        runId: "run_1",
        conversationId: "conv_1",
        signal: new AbortController().signal,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        clock,
      });
      expect(JSON.stringify(result)).toContain("example.com");
    },
  },
};

// --- Obsidian -------------------------------------------------------------------------------

// The vault watcher is `persistent: false`, so it never shows up in the process's active
// resources. The change source is wrapped instead: open handles = starts not yet closed.
const watchHandles = { opened: 0, closed: 0 };
function openFsWatchers(): number {
  return watchHandles.opened - watchHandles.closed;
}

async function buildObsidian(config: unknown): Promise<IntegrationFixture> {
  const root = mkdtempSync(join(tmpdir(), "anton-contract-vault-"));
  mkdirSync(join(root, "Anton"), { recursive: true });
  writeFileSync(join(root, "Note.md"), "# Note\n\nAnton contract fixture.\n");
  const database: SqliteDatabase = openDatabase({ path: ":memory:" });
  migrateDatabase(database);
  const memory = await createMemoryService({
    obsidian: {
      vaultPath: root,
      excludedFolders: [],
      watch: true,
      writeEnabled: true,
      writableFolders: ["Anton"],
    },
    database,
    clock,
    logger: createLogger({ level: "silent", secretValues: [] }),
    wrapChangeSource: (source) => ({
      start: async (listener) => {
        await source.start(listener);
        watchHandles.opened += 1;
      },
      close: async () => {
        watchHandles.closed += 1;
        await source.close();
      },
    }),
  });
  if (memory === undefined) throw new Error("fixture vault could not be opened");
  await memory.reindex();
  // The raw value is forwarded on purpose: the bad-config case must reach the schema unchanged.
  const watch =
    typeof config === "object" && config !== null && "watch" in config ? config.watch : true;
  const integration = createObsidianIntegration({ clock, memory, watch: watch as boolean });
  watchHandles.opened = 0;
  watchHandles.closed = 0;
  return {
    integration,
    registry: createToolRegistry(),
    openResources: openFsWatchers,
    dispose: async () => {
      await memory.close();
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const obsidianHarness: IntegrationContractHarness = {
  create: () => buildObsidian({ watch: true }),
  createWithConfig: (config) => buildObsidian(config),
  invalidConfigs: [{ config: { watch: "canary-watch-9", extra: "x" }, canary: "canary-watch-9" }],
  secrets: ["anton-contract-vault"],
  mockedApi: {
    description: "obsidian.search finds the generated note",
    run: async (fixture) => {
      const tool = fixture.registry.resolve("obsidian.search");
      const parsed = tool?.implementation.parseInput({ query: "contract fixture" });
      if (parsed === undefined || !parsed.ok) throw new Error("input rejected");
      const result = await tool?.implementation.execute(parsed.value, {
        runId: "run_1",
        conversationId: "conv_1",
        signal: new AbortController().signal,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        clock,
      });
      expect(JSON.stringify(result)).toContain("Note.md");
    },
  },
};

// --- MCP ------------------------------------------------------------------------------------

interface McpScript {
  opened: number;
  closed: number;
  connectError: boolean;
}

async function buildMcp(config: unknown): Promise<IntegrationFixture> {
  const script: McpScript = { opened: 0, closed: 0, connectError: false };
  const servers = parseMcpConfig({
    servers: [
      { id: "fake", transport: "stdio", command: process.execPath, enabled: true, autoPin: true },
    ],
  });
  const create = (): McpConnection => {
    script.opened += 1;
    return {
      connect: () =>
        script.connectError
          ? Promise.reject(new McpError("connect_failed", "x"))
          : Promise.resolve(),
      listTools: () =>
        Promise.resolve([{ name: "echo", description: "d", inputSchema: { type: "object" } }]),
      callTool: (name) =>
        Promise.resolve({ text: `ran ${name}`, isError: false, truncated: false }),
      close: () => {
        script.closed += 1;
        return Promise.resolve();
      },
      onClose: () => undefined,
    };
  };
  const registry = createToolRegistry();
  // Switched off at the start: the integration's `start` is what connects it.
  const manager = createMcpClientManager({
    servers,
    createConnection: create,
    reconnectInitialMs: 5,
    reconnectMaxMs: 20,
    disabledServerIds: new Set(["fake"]),
  });
  const provider = createMcpToolProvider({ manager, registry, servers, revokeApprovals: () => 0 });
  manager.onToolsChanged((id) => provider.sync(id));
  await manager.start();
  const integration = createMcpServerIntegration({
    server: config,
    manager,
    toolIdsOf: (serverId) => provider.registeredIdsFor(serverId),
    clock,
  });
  return {
    integration,
    registry,
    openResources: () => script.opened - script.closed,
    settle: async () => {
      if (integration.state !== "running") return;
      await vi.waitFor(() => {
        expect(manager.health()[0]?.state).toBe("connected");
        expect(provider.registeredIdsFor("fake")).toContain("mcp.fake.echo");
      });
    },
    dispose: () => manager.stop(),
  };
}

const mcpHarness: IntegrationContractHarness = {
  create: () => buildMcp({ id: "fake", enabled: true }),
  createWithConfig: (config) => buildMcp(config),
  invalidConfigs: [
    { config: { id: "Bad Id canary-mcp-5", enabled: true }, canary: "canary-mcp-5" },
    { config: { id: "fake", enabled: "canary-flag-3" }, canary: "canary-flag-3" },
  ],
  secrets: [],
  mockedApi: {
    description: "a call reaches the fake MCP connection and the tool is registered",
    run: (fixture) => {
      const tool = fixture.registry.resolve("mcp.fake.echo");
      expect(tool?.metadata.source).toBe("mcp");
      return Promise.resolve();
    },
  },
};

describe("every integration runs the contract suite", () => {
  runIntegrationContractTests("web search", webSearchHarness, { describe, it });
  runIntegrationContractTests("obsidian", obsidianHarness, { describe, it });
  runIntegrationContractTests("mcp server", mcpHarness, { describe, it });
});

describe("native integration contract", () => {
  // The native group takes no config at all, so the bad-config case feeds a strict empty schema.
  runIntegrationContractTests(
    "native",
    {
      ...nativeHarness,
      invalidConfigs: [{ config: { unexpected: "canary-native-1" }, canary: "canary-native-1" }],
      createWithConfig: (config) => buildNativeStrict(config),
    },
    { describe, it },
  );
});

function buildNativeStrict(config: unknown): Promise<IntegrationFixture> {
  createIntegration({
    id: "native",
    displayName: "Built-in tools",
    configSchema: z.strictObject({}),
    config,
    clock,
    build: () => ({ tools: createToolSet([]), permissions: [] }),
  });
  return buildNative();
}
