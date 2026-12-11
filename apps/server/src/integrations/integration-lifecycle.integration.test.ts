import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteAuditLog, migrateDatabase, openDatabase } from "@anton/database";
import type { SqliteDatabase } from "@anton/database";
import { WebSearchError } from "@anton/integration-web-search";
import type { SearchProvider } from "@anton/integration-web-search";
import { createToolSelector, createDiscoveryStore, SEARCH_TOOLS_ID } from "@anton/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { createMemoryService } from "../memory/create-memory-service.js";
import type { MemoryService } from "../memory/index.js";
import { createNativeToolRegistry } from "../tools/native-tools.js";
import { wireIntegrations } from "../wire-integrations.js";
import { createToolRegistry } from "@anton/tool-registry";
import {
  AUTH_FAILURE_DECAY_MS,
  createNativeIntegration,
  createObsidianIntegration,
  createWebSearchIntegration,
} from "./builtin-integrations.js";
import { steppingClock } from "./integration-rig.test-support.js";

// The P7-06 acceptance: disabling an integration stops its activity and hides its tools, keeps its
// data, and enabling it again restarts it. Real wiring over a generated vault and a temp database.

const KEY = "BSA-lifecycle-key-0123456789";
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  sourceCounter.opened = 0;
  sourceCounter.closed = 0;
});

function database(): SqliteDatabase {
  const db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
  cleanup.push(() => {
    if (db.isOpen) db.close();
  });
  return db;
}

async function vault(): Promise<MemoryService> {
  const root = mkdtempSync(join(tmpdir(), "anton-lifecycle-vault-"));
  mkdirSync(join(root, "Anton"));
  writeFileSync(join(root, "A.md"), "# A\n\nlifecycle note\n");
  const db = database();
  const memory = await createMemoryService({
    obsidian: {
      vaultPath: root,
      excludedFolders: [],
      watch: true,
      writeEnabled: false,
      writableFolders: [],
    },
    database: db,
    clock: { now: () => new Date() },
    logger: createLogger({ level: "silent", secretValues: [] }),
    wrapChangeSource: (source) => ({
      start: async (listener) => {
        await source.start(listener);
        sourceCounter.opened += 1;
      },
      close: async () => {
        sourceCounter.closed += 1;
        await source.close();
      },
    }),
  });
  if (memory === undefined) throw new Error("vault did not open");
  await memory.reindex();
  cleanup.push(async () => {
    await memory.close();
    rmSync(root, { recursive: true, force: true });
  });
  return memory;
}

// The vault watcher is `persistent: false`, so it never appears in the process's active resources.
// The change source is wrapped instead: open sources = starts that were not closed.
const sourceCounter = { opened: 0, closed: 0 };
function fsWatchers(): number {
  return sourceCounter.opened - sourceCounter.closed;
}

async function stack(options: { search?: SearchProvider; withVault?: boolean }) {
  const db = database();
  const clock = steppingClock();
  const audit = createSqliteAuditLog(db, { clock, ids: createIdGenerator() });
  const toolRegistry = createNativeToolRegistry("production");
  const integrations = [createNativeIntegration({ clock, registry: toolRegistry })];
  let memory: MemoryService | undefined;
  if (options.withVault === true) {
    memory = await vault();
    integrations.push(createObsidianIntegration({ clock, memory, watch: true }));
    const obsidian = integrations.at(-1);
    obsidian?.tools.register(toolRegistry);
  }
  if (options.search !== undefined) {
    const web = createWebSearchIntegration({ apiKey: KEY, clock, provider: options.search });
    web.tools.register(toolRegistry);
    integrations.push(web);
  }
  const wired = wireIntegrations({ database: db, clock, audit, toolRegistry, integrations });
  await wired.registry.startEnabled();
  cleanup.push(() => wired.registry.stopAll());
  return { wired, toolRegistry, memory, db };
}

describe("disable and re-enable (P7-06 acceptance)", () => {
  it("disabling Obsidian stops the watcher, hides its tools and keeps the index; enabling restarts it", async () => {
    const baseline = fsWatchers();
    const { wired, toolRegistry, memory } = await stack({ withVault: true });
    await vi.waitFor(() => {
      expect(memory?.status().watcher).toBe("running");
    });
    expect(fsWatchers()).toBeGreaterThan(baseline);
    const indexed = memory?.status().stats.indexedNotes;

    await wired.registry.setEnabled("obsidian", false, "user");
    expect(memory?.status().watcher).toBe("disabled");
    expect(fsWatchers()).toBe(baseline);
    expect(toolRegistry.get("obsidian.search")?.enabled).toBe(false);
    expect(
      toolRegistry
        .listForModel({ grantedPermissions: new Set(["memory.read"]) })
        .map((t) => t.name),
    ).not.toContain("obsidian.search");
    // Data kept: the index and the notes are untouched, but nothing reads them while it is off.
    expect(memory?.status().stats.indexedNotes).toBe(indexed);
    expect(memory?.isActive()).toBe(false);
    expect(memory?.search("lifecycle")).toEqual([]);

    await wired.registry.setEnabled("obsidian", true, "user");
    await vi.waitFor(() => {
      expect(memory?.status().watcher).toBe("running");
    });
    expect(toolRegistry.get("obsidian.search")?.enabled).toBe(true);
    expect(fsWatchers()).toBeGreaterThan(baseline);
    expect(memory?.search("lifecycle").length).toBeGreaterThan(0);
  });

  it("a vault switched off before a restart stays stopped and its watcher never opens", async () => {
    const db = database();
    const clock = steppingClock();
    const audit = createSqliteAuditLog(db, { clock, ids: createIdGenerator() });
    // First run: the user turns Obsidian off.
    const memoryA = await vault();
    const registryA = createNativeToolRegistry("production");
    const obsidianA = createObsidianIntegration({ clock, memory: memoryA, watch: true });
    obsidianA.tools.register(registryA);
    const first = wireIntegrations({
      database: db,
      clock,
      audit,
      toolRegistry: registryA,
      integrations: [obsidianA],
    });
    await first.registry.setEnabled("obsidian", false, "user");

    // Second run over the same database: the stored choice is applied before anything starts.
    const baseline = fsWatchers();
    const memoryB = await vault();
    const registryB = createNativeToolRegistry("production");
    const obsidianB = createObsidianIntegration({ clock, memory: memoryB, watch: true });
    obsidianB.tools.register(registryB);
    const second = wireIntegrations({
      database: db,
      clock,
      audit,
      toolRegistry: registryB,
      integrations: [obsidianB],
    });
    await second.registry.startEnabled();
    expect(memoryB.status().watcher).toBe("disabled");
    expect(fsWatchers()).toBe(baseline);
    expect(registryB.get("obsidian.search")?.enabled).toBe(false);
  });

  it("disabling web search hides the tool and keeps it registered for a later enable", async () => {
    const { wired, toolRegistry } = await stack({
      search: {
        search: () =>
          Promise.resolve([{ title: "t", url: "https://e.com", snippet: "s", domain: "e.com" }]),
      },
    });
    await wired.registry.setEnabled("web_search", false, "user");
    expect(toolRegistry.get("web.search")?.enabled).toBe(false);
    await wired.registry.setEnabled("web_search", true, "user");
    expect(toolRegistry.get("web.search")?.enabled).toBe(true);
  });
});

describe("health feeds tool discovery (ADR-0056)", () => {
  function selectorOver(
    toolRegistry: ReturnType<typeof createNativeToolRegistry>,
    wired: Awaited<ReturnType<typeof stack>>["wired"],
  ) {
    return createToolSelector({
      catalog: toolRegistry,
      store: createDiscoveryStore(),
      config: {
        maxOffered: 12,
        essentialToolIds: [],
        searchToolId: SEARCH_TOOLS_ID,
        isHealthy: (tool) => wired.registry.isToolHealthy(tool),
      },
    });
  }

  function failing(code: "auth_failed" | "rate_limited"): SearchProvider {
    return { search: () => Promise.reject(new WebSearchError(code, "fixed")) };
  }

  async function callSearch(
    toolRegistry: ReturnType<typeof createNativeToolRegistry>,
  ): Promise<void> {
    const tool = toolRegistry.resolve("web.search");
    const parsed = tool?.implementation.parseInput({ query: "q" });
    if (parsed === undefined || !parsed.ok) throw new Error("rejected");
    await tool?.implementation.execute(parsed.value, {
      runId: "run_1",
      conversationId: "conv_1",
      signal: new AbortController().signal,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      clock: { now: () => new Date() },
    });
  }

  const names = (selected: readonly { name: string }[]): string[] =>
    selected.map((tool) => tool.name);
  const ask = {
    runId: "run_1",
    userText: "search the web",
    grantedPermissions: new Set(["browser.read"] as const),
  };

  it("an auth failure (error) hides the tool; a good call brings it back", async () => {
    let provider: SearchProvider = failing("auth_failed");
    const { wired, toolRegistry } = await stack({ search: { search: (r) => provider.search(r) } });
    const selector = selectorOver(toolRegistry, wired);
    expect(names(selector.select(ask))).toContain("web.search");

    await callSearch(toolRegistry);
    expect(wired.registry.list().find((i) => i.id === "web_search")).toMatchObject({
      status: "error",
      health: { lastErrorCode: "auth_failed" },
    });
    expect(names(selector.select(ask))).not.toContain("web.search");

    provider = { search: () => Promise.resolve([]) };
    // The tool is hidden, so the model cannot call it again; a health probe or the user's retry
    // does. Calling the implementation directly stands for that retry.
    await callSearch(toolRegistry);
    expect(names(selector.select(ask))).toContain("web.search");
  });

  it("a rate limit (degraded) is still offered: the next call may work", async () => {
    const { wired, toolRegistry } = await stack({ search: failing("rate_limited") });
    const selector = selectorOver(toolRegistry, wired);
    await callSearch(toolRegistry);
    expect(wired.registry.list().find((i) => i.id === "web_search")).toMatchObject({
      status: "degraded",
      health: { lastErrorCode: "rate_limited" },
    });
    expect(names(selector.select(ask))).toContain("web.search");
  });

  it("a tool no integration owns is healthy", async () => {
    const { wired, toolRegistry } = await stack({});
    expect(wired.registry.isToolHealthy({ id: "memory.search" } as never)).toBe(true);
    expect(toolRegistry.get("memory.search")).toBeUndefined();
  });
});

describe("registry: concurrency and the window during stop (review fixes)", () => {
  it("two concurrent disables and an enable during a disable end in a consistent state", async () => {
    const { wired, memory } = await stack({ withVault: true });
    const one = wired.registry.setEnabled("obsidian", false, "user");
    const two = wired.registry.setEnabled("obsidian", false, "user");
    const three = wired.registry.setEnabled("obsidian", true, "user");
    const results = await Promise.all([one, two, three]);
    expect(results.map((r) => r.changed)).toEqual([true, false, true]);
    expect(wired.registry.list().find((i) => i.id === "obsidian")?.enabled).toBe(true);
    await vi.waitFor(() => {
      expect(memory?.status().watcher).toBe("running");
    });
  });

  it("a call to obsidian.search while stop() is pending is rejected", async () => {
    const { wired, toolRegistry, memory } = await stack({ withVault: true });
    let releaseStop: () => void = () => undefined;
    const realPause = memory?.pause.bind(memory);
    if (memory === undefined || realPause === undefined) throw new Error("no vault");
    memory.pause = () =>
      new Promise<void>((resolve) => {
        releaseStop = () => {
          void realPause().then(resolve);
        };
      });
    const disabling = wired.registry.setEnabled("obsidian", false, "user");
    await vi.waitFor(() => {
      expect(toolRegistry.get("obsidian.search")?.enabled).toBe(false);
    });
    releaseStop();
    await disabling;
  });
});

describe("web search: auth failure decay and reset (review fixes)", () => {
  async function failOnce(): Promise<{
    integration: ReturnType<typeof createWebSearchIntegration>;
    toolRegistry: ReturnType<typeof createToolRegistry>;
    now: { t: number };
  }> {
    const now = { t: Date.parse("2026-12-11T10:00:00.000Z") };
    const clock = { now: () => new Date(now.t) };
    const toolRegistry = createToolRegistry();
    const integration = createWebSearchIntegration({
      apiKey: KEY,
      clock,
      provider: { search: () => Promise.reject(new WebSearchError("auth_failed", "x")) },
    });
    integration.tools.register(toolRegistry);
    await integration.start();
    const tool = toolRegistry.resolve("web.search");
    const parsed = tool?.implementation.parseInput({ query: "q" });
    if (parsed === undefined || !parsed.ok) throw new Error("rejected");
    await tool?.implementation.execute(parsed.value, {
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
    return { integration, toolRegistry, now };
  }

  it("an auth failure expires after the decay window and the tool is offered again", async () => {
    const { integration, now } = await failOnce();
    expect(integration.health().status).toBe("error");
    now.t += AUTH_FAILURE_DECAY_MS - 1;
    expect(integration.health().status).toBe("error");
    now.t += 1;
    expect(integration.health().status).toBe("ok");
  });

  it("a stop and start forgets the last failure", async () => {
    const { integration } = await failOnce();
    expect(integration.health().status).toBe("error");
    await integration.stop();
    await integration.start();
    expect(integration.health().status).toBe("ok");
  });
});

describe("enable result (review fixes)", () => {
  it("returns the health of the start, so a failed start is not silent", async () => {
    const { wired } = await stack({ withVault: true });
    await wired.registry.setEnabled("obsidian", false, "user");
    const change = await wired.registry.setEnabled("obsidian", true, "user");
    expect(change).toMatchObject({ changed: true, health: { status: "ok", errorCode: null } });
    expect((await wired.registry.setEnabled("obsidian", true, "user")).health).toBeUndefined();
  });
});
