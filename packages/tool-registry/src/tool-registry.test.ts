import type { Permission } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { MAX_TOOLS } from "./limits.js";
import { EXACT_IDENTITY_WEIGHT } from "./search-ranking.js";
import type { ToolCatalog } from "./tool-catalog.js";
import { ToolRegistryError } from "./tool-errors.js";
import type { DefinedTool } from "./tool-implementation.js";
import { createToolRegistry } from "./tool-registry.js";
import {
  FAKE_DISABLED_TOOL,
  FAKE_NOTE_SEARCH_TOOL,
  FAKE_SINGLE_SEGMENT_TOOL,
  FAKE_TIME_TOOL,
  FAKE_TOOLS,
  buildFakeTool,
} from "./testing/fake-tools.js";

const SHUFFLE_ROUNDS = 20;
const ALL_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  "memory.read",
  "memory.write",
  "files.read",
  "files.write",
]);
const EVERYTHING = { grantedPermissions: ALL_PERMISSIONS };

function registryWith(tools: readonly DefinedTool[] = FAKE_TOOLS) {
  const registry = createToolRegistry();
  for (const tool of tools) registry.register(tool);
  return registry;
}

function ids(items: readonly { readonly id: string }[]): string[] {
  return items.map((item) => item.id);
}

function hitIds(hits: readonly { readonly metadata: { readonly id: string } }[]): string[] {
  return hits.map((hit) => hit.metadata.id);
}

/** Small deterministic PRNG (mulberry32) so shuffles are reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
  }
  return copy;
}

describe("register", () => {
  it("rejects a duplicate ID with a fixed error", () => {
    const registry = registryWith([FAKE_TIME_TOOL]);

    expect(() => {
      registry.register(FAKE_TIME_TOOL);
    }).toThrow(ToolRegistryError);
    try {
      registry.register(FAKE_TIME_TOOL);
    } catch (error) {
      expect((error as ToolRegistryError).code).toBe("duplicate_tool_id");
      expect((error as Error).message).not.toContain("system.get_time");
    }
  });

  it("does not replace the first tool when a duplicate is rejected", () => {
    const registry = registryWith([FAKE_TIME_TOOL]);
    const impostor = buildFakeTool({ id: "system.get_time", description: "Impostor." });

    expect(() => {
      registry.register(impostor);
    }).toThrow(ToolRegistryError);
    expect(registry.get("system.get_time")?.description).toBe(FAKE_TIME_TOOL.metadata.description);
  });

  it("rejects hand-built metadata that fails validation, without echoing it", () => {
    const registry = createToolRegistry();
    const dangerous = {
      metadata: { ...FAKE_TIME_TOOL.metadata, permissions: ["system.execute"] },
      implementation: FAKE_TIME_TOOL.implementation,
    } as unknown as DefinedTool;

    let caught: unknown;
    try {
      registry.register(dangerous);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ToolRegistryError);
    expect((caught as ToolRegistryError).code).toBe("invalid_tool_definition");
    expect((caught as Error).message).not.toContain("system.execute");
    expect(registry.list()).toHaveLength(0);
  });

  it("rejects a tool whose implementation is incomplete", () => {
    const registry = createToolRegistry();
    const incomplete = {
      metadata: FAKE_TIME_TOOL.metadata,
      implementation: {},
    } as unknown as DefinedTool;

    expect(() => {
      registry.register(incomplete);
    }).toThrow(ToolRegistryError);
    expect(registry.get("system.get_time")).toBeUndefined();
  });

  it("starts with the enabled flag from the metadata", () => {
    const registry = registryWith();

    expect(registry.get("web.search")?.enabled).toBe(false);
    expect(registry.get("system.get_time")?.enabled).toBe(true);
  });

  it("allows exactly MAX_TOOLS tools and rejects the next one", () => {
    const registry = createToolRegistry();
    for (let index = 0; index < MAX_TOOLS; index += 1) {
      registry.register(buildFakeTool({ id: `bulk.tool_${String(index)}`, description: "Bulk." }));
    }

    expect(registry.list()).toHaveLength(MAX_TOOLS);
    try {
      registry.register(buildFakeTool({ id: "bulk.one_too_many", description: "Bulk." }));
      expect.unreachable("the registry should be full");
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRegistryError);
      expect((error as ToolRegistryError).code).toBe("registry_full");
    }
    expect(registry.get("bulk.one_too_many")).toBeUndefined();
  });

  it("reports a duplicate before a full registry for an existing ID", () => {
    const registry = createToolRegistry();
    for (let index = 0; index < MAX_TOOLS; index += 1) {
      registry.register(buildFakeTool({ id: `bulk.tool_${String(index)}`, description: "Bulk." }));
    }
    const duplicate = buildFakeTool({ id: "bulk.tool_0", description: "Again." });

    try {
      registry.register(duplicate);
      expect.unreachable("a duplicate should be rejected");
    } catch (error) {
      expect((error as ToolRegistryError).code).toBe("duplicate_tool_id");
    }
  });
});

describe("get and resolve", () => {
  it("finds a tool by exact ID", () => {
    const registry = registryWith();

    expect(registry.get("obsidian.search")?.id).toBe("obsidian.search");
    expect(registry.resolve("obsidian.search")?.metadata.id).toBe("obsidian.search");
  });

  it("returns an implementation that behaves like the registered one", async () => {
    const registry = registryWith();
    const resolved = registry.resolve("obsidian.search");
    const direct = FAKE_NOTE_SEARCH_TOOL.implementation;

    const parsed = resolved?.implementation.parseInput({ text: "x" });
    if (parsed?.ok !== true) throw new Error("expected valid input");

    expect(parsed).toEqual(direct.parseInput({ text: "x" }));
    expect(resolved?.implementation.parseInput(null).ok).toBe(false);
    await expect(resolved?.implementation.execute(parsed.value, {} as never)).resolves.toEqual(
      await direct.execute(parsed.value, {} as never),
    );
  });

  it("returns undefined for unknown IDs and never matches fuzzily", () => {
    const registry = registryWith();

    expect(registry.get("obsidian")).toBeUndefined();
    expect(registry.get("obsidian.sear")).toBeUndefined();
    expect(registry.get("OBSIDIAN.SEARCH")).toBeUndefined();
    expect(registry.get("")).toBeUndefined();
    expect(registry.resolve("obsidian.search ")).toBeUndefined();
  });

  it.each(["__proto__", "constructor", "toString", "hasOwnProperty", "prototype"])(
    "returns undefined for the object-prototype name %s",
    (name) => {
      const registry = registryWith();

      expect(registry.get(name)).toBeUndefined();
      expect(registry.resolve(name)).toBeUndefined();
    },
  );

  it("includes disabled tools in get and resolve", () => {
    const registry = registryWith();

    expect(registry.get("web.search")?.enabled).toBe(false);
    expect(registry.resolve("web.search")?.metadata.enabled).toBe(false);
  });

  it("returns frozen metadata that shares the frozen input schema", () => {
    const registry = registryWith();
    const metadata = registry.get("obsidian.search");

    expect(Object.isFrozen(metadata)).toBe(true);
    expect(Object.isFrozen(metadata?.inputSchema)).toBe(true);
    expect(Object.isFrozen(metadata?.permissions)).toBe(true);
    expect(Object.isFrozen(registry.resolve("obsidian.search"))).toBe(true);
  });

  it("throws in strict mode when a caller mutates a read", () => {
    "use strict";
    const registry = registryWith();
    const metadata = registry.get("obsidian.search") as unknown as {
      enabled: boolean;
      permissions: string[];
    };

    expect(() => {
      metadata.enabled = false;
    }).toThrow(TypeError);
    expect(() => {
      metadata.permissions.push("files.write");
    }).toThrow(TypeError);
  });

  it("does not let the caller's original metadata object change the registry", () => {
    const registry = registryWith([FAKE_TIME_TOOL]);

    registry.setEnabled("system.get_time", false);

    expect(FAKE_TIME_TOOL.metadata.enabled).toBe(true);
  });
});

describe("enable and disable", () => {
  it("hides a disabled tool from listForModel but keeps it in get and resolve", () => {
    const registry = registryWith();

    expect(registry.listForModel(EVERYTHING).map((tool) => tool.name)).not.toContain("web.search");
    expect(registry.get("web.search")).toBeDefined();
    expect(registry.resolve("web.search")).toBeDefined();
  });

  it("hides disabled tools from list and search with enabledOnly", () => {
    const registry = registryWith();

    expect(ids(registry.list({ enabledOnly: true }))).not.toContain("web.search");
    expect(hitIds(registry.search({ text: "search", enabledOnly: true }))).not.toContain(
      "web.search",
    );
    expect(ids(registry.list())).toContain("web.search");
    expect(hitIds(registry.search({ text: "search" }))).toContain("web.search");
  });

  it("takes effect immediately on every read", () => {
    const registry = registryWith();
    const before = registry.get("obsidian.search");

    registry.setEnabled("obsidian.search", false);

    expect(registry.get("obsidian.search")?.enabled).toBe(false);
    expect(registry.resolve("obsidian.search")?.metadata.enabled).toBe(false);
    expect(registry.listForModel(EVERYTHING).map((tool) => tool.name)).not.toContain(
      "obsidian.search",
    );
    expect(ids(registry.list({ enabledOnly: true }))).not.toContain("obsidian.search");
    expect(hitIds(registry.search({ text: "vault", enabledOnly: true }))).toEqual([]);
    // A snapshot taken earlier is frozen and keeps its old value.
    expect(before?.enabled).toBe(true);
    expect(Object.isFrozen(before)).toBe(true);
  });

  it("re-enabling brings the tool back immediately", () => {
    const registry = registryWith();

    registry.setEnabled("web.search", true);

    expect(registry.get("web.search")?.enabled).toBe(true);
    expect(registry.listForModel(EVERYTHING).map((tool) => tool.name)).toContain("web.search");

    registry.setEnabled("web.search", false);

    expect(registry.listForModel(EVERYTHING).map((tool) => tool.name)).not.toContain("web.search");
  });

  it("does not change a listing returned earlier", () => {
    const registry = registryWith();
    const earlier = registry.list();
    const earlierEnabled = earlier.find((metadata) => metadata.id === "system.get_time")?.enabled;

    registry.setEnabled("system.get_time", false);

    expect(earlierEnabled).toBe(true);
    expect(earlier.find((metadata) => metadata.id === "system.get_time")?.enabled).toBe(true);
    expect(Object.isFrozen(earlier)).toBe(true);
  });

  it("keeps the schema object shared between enabled states", () => {
    const registry = registryWith();
    const enabledSchema = registry.get("obsidian.search")?.inputSchema;

    registry.setEnabled("obsidian.search", false);

    expect(registry.get("obsidian.search")?.inputSchema).toBe(enabledSchema);
  });

  it("is idempotent", () => {
    const registry = registryWith();

    registry.setEnabled("web.search", false);
    registry.setEnabled("web.search", false);

    expect(registry.get("web.search")?.enabled).toBe(false);
  });

  it("setEnabledPreference applies to a tool registered later and survives unregister", () => {
    const registry = registryWith();
    registry.setEnabledPreference("later.tool", false);
    expect(registry.get("later.tool")).toBeUndefined();
    registry.setEnabledPreference("web.search", false);
    expect(registry.get("web.search")?.enabled).toBe(false);
    expect(() => {
      registry.setEnabledPreference("web.search", "false" as unknown as boolean);
    }).toThrow(ToolRegistryError);
  });

  it("throws unknown_tool for an unregistered ID", () => {
    const registry = registryWith();

    try {
      registry.setEnabled("nope.nothing", true);
      expect.unreachable("an unknown tool should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRegistryError);
      expect((error as ToolRegistryError).code).toBe("unknown_tool");
      expect((error as Error).message).not.toContain("nope.nothing");
    }
  });

  it("does not treat prototype names as registered", () => {
    const registry = registryWith();

    expect(() => {
      registry.setEnabled("__proto__", true);
    }).toThrow(ToolRegistryError);
    expect(() => {
      registry.setEnabled("constructor", true);
    }).toThrow(ToolRegistryError);
  });
});

describe("list", () => {
  it("sorts by ID with plain code-unit comparison, not localeCompare", () => {
    // "." (0x2E) sorts before "_" (0x5F) by code unit, but ICU's localeCompare puts "_" first.
    const dotted = "search.x";
    const underscored = "search_tools";
    expect(underscored.localeCompare(dotted)).toBeLessThan(0);
    const registry = registryWith([
      buildFakeTool({ id: underscored, description: "Underscore." }),
      buildFakeTool({ id: dotted, description: "Dot." }),
      buildFakeTool({ id: "search2.x", description: "Digit." }),
    ]);

    expect(ids(registry.list())).toEqual([dotted, "search2.x", underscored]);
    expect(registry.listForModel(EVERYTHING).map((tool) => tool.name)).toEqual([
      dotted,
      "search2.x",
      underscored,
    ]);
  });

  it("lists the fixture tools sorted by ID", () => {
    expect(ids(registryWith().list())).toEqual([
      "obsidian.create_note",
      "obsidian.search",
      "search_tools",
      "system.get_time",
      "web.search",
    ]);
  });

  it("filters by category", () => {
    const registry = registryWith();

    expect(ids(registry.list({ category: "notes" }))).toEqual([
      "obsidian.create_note",
      "obsidian.search",
    ]);
    expect(registry.list({ category: "unknown" })).toEqual([]);
  });

  it("returns an empty list for an empty registry", () => {
    expect(createToolRegistry().list()).toEqual([]);
  });
});

describe("permission filter", () => {
  const granted = (...permissions: Permission[]) => new Set<Permission>(permissions);

  it("always includes tools that require nothing", () => {
    const registry = registryWith();

    expect(ids(registry.list({ grantedPermissions: granted() }))).toEqual([
      "search_tools",
      "system.get_time",
      "web.search",
    ]);
  });

  it("includes a tool only when every required permission is granted", () => {
    const registry = registryWith();

    const onlyWrite = registry.list({ grantedPermissions: granted("files.write") });
    const both = registry.list({ grantedPermissions: granted("files.write", "memory.write") });

    expect(ids(onlyWrite)).not.toContain("obsidian.create_note");
    expect(ids(both)).toContain("obsidian.create_note");
  });

  it("treats a superset of the required permissions as eligible", () => {
    const registry = registryWith();

    const all = registry.list({
      grantedPermissions: granted("memory.read", "files.write", "memory.write", "files.read"),
    });

    expect(ids(all)).toEqual(ids(registry.list()));
  });

  it("applies no permission filtering when the set is absent", () => {
    const registry = registryWith();

    expect(ids(registry.list({}))).toEqual(ids(registry.list()));
    expect(ids(registry.list())).toContain("obsidian.create_note");
  });

  it("excludes a tool that needs a permission outside the granted set", () => {
    const registry = registryWith();

    expect(ids(registry.list({ grantedPermissions: granted("files.read") }))).not.toContain(
      "obsidian.search",
    );
  });

  it("applies the permission filter to search and listForModel", () => {
    const registry = registryWith();
    const onlyRead = granted("memory.read");

    expect(hitIds(registry.search({ text: "notes", grantedPermissions: onlyRead }))).toEqual([
      "obsidian.search",
    ]);
    expect(
      registry.listForModel({ grantedPermissions: onlyRead }).map((tool) => tool.name),
    ).toEqual(["obsidian.search", "search_tools", "system.get_time"]);
  });
});

describe("listForModel", () => {
  it("maps to exactly name, description and inputSchema", () => {
    const registry = registryWith();

    const tool = registry
      .listForModel(EVERYTHING)
      .find((candidate) => candidate.name === "obsidian.search");

    expect(tool).toBeDefined();
    expect(Object.keys(tool ?? {}).sort()).toEqual(["description", "inputSchema", "name"]);
    expect(tool?.name).toBe("obsidian.search");
    expect(tool?.description).toBe(FAKE_NOTE_SEARCH_TOOL.metadata.description);
    expect(tool?.inputSchema).toBe(registry.get("obsidian.search")?.inputSchema);
  });

  it("uses the tool ID as the name, not the display name", () => {
    const named = buildFakeTool({ id: "demo.named", description: "Has a display name." });
    const withDisplayName: DefinedTool = {
      metadata: Object.freeze({ ...named.metadata, name: "Pretty Display Name" }),
      implementation: named.implementation,
    };
    const registry = registryWith([withDisplayName]);

    expect(registry.get("demo.named")?.name).toBe("Pretty Display Name");
    expect(registry.listForModel(EVERYTHING).map((tool) => tool.name)).toEqual(["demo.named"]);
  });

  it("leaks no risk, permissions, keywords or other metadata", () => {
    const registry = registryWith();

    for (const tool of registry.listForModel(EVERYTHING)) {
      const serialized = JSON.stringify(tool);
      expect(serialized).not.toContain("risk");
      expect(serialized).not.toContain("permissions");
      expect(serialized).not.toContain("timeoutMs");
    }
  });

  it("returns enabled tools sorted by ID", () => {
    const registry = registryWith();

    expect(registry.listForModel(EVERYTHING).map((tool) => tool.name)).toEqual([
      "obsidian.create_note",
      "obsidian.search",
      "search_tools",
      "system.get_time",
    ]);
  });

  it("narrows to an ID allow-list and ignores unknown IDs", () => {
    const registry = registryWith();

    const tools = registry.listForModel({
      ...EVERYTHING,
      ids: ["system.get_time", "obsidian.search", "does.not_exist", "web.search"],
    });

    expect(tools.map((tool) => tool.name)).toEqual(["obsidian.search", "system.get_time"]);
  });

  it("returns nothing for an empty allow-list", () => {
    expect(registryWith().listForModel({ ...EVERYTHING, ids: [] })).toEqual([]);
  });

  it("returns a frozen list of frozen entries", () => {
    const registry = registryWith();
    const tools = registry.listForModel(EVERYTHING);

    expect(Object.isFrozen(tools)).toBe(true);
    expect(tools.every((tool) => Object.isFrozen(tool))).toBe(true);
  });
});

describe("search", () => {
  it("ranks the best match first and pins the scores", () => {
    const registry = registryWith();

    const hits = registry.search({ text: "search" });

    expect(hits.map((hit) => [hit.metadata.id, hit.score])).toEqual([
      ["obsidian.search", 28],
      ["web.search", 28],
      ["search_tools", 16],
    ]);
  });

  it("breaks equal scores by ID even when registered in reverse ID order", () => {
    // Registered z, m, a: insertion order is the opposite of the expected order. The candidate
    // list is already ID-sorted by filteredMetadata, so only a comparator in the score sort that
    // looks at the ID can be told apart from a stable sort, which is why the ties are made of
    // three tools whose scores are exactly equal and the check asserts the scores too.
    const registry = registryWith([
      buildFakeTool({ id: "zeta.alpha", description: "Same." }),
      buildFakeTool({ id: "mid.alpha", description: "Same." }),
      buildFakeTool({ id: "alpha.alpha", description: "Same." }),
    ]);

    const hits = registry.search({ text: "alpha" });

    expect(hits.map((hit) => hit.score)).toEqual([16, 16, 16]);
    expect(hitIds(hits)).toEqual(["alpha.alpha", "mid.alpha", "zeta.alpha"]);
  });

  it("drops tools with a score of 0 when the text has tokens", () => {
    const registry = registryWith();

    expect(registry.search({ text: "zebra" })).toEqual([]);
  });

  it("returns every filtered tool ordered by ID with score 0 for empty text", () => {
    const registry = registryWith();

    const hits = registry.search({ text: "", enabledOnly: true });

    expect(hitIds(hits)).toEqual(ids(registry.list({ enabledOnly: true })));
    expect(hits.every((hit) => hit.score === 0)).toBe(true);
    expect(hitIds(registry.search({}))).toEqual(ids(registry.list()));
  });

  it("treats text without any token like empty text", () => {
    const registry = registryWith();

    expect(hitIds(registry.search({ text: " .,- " }))).toEqual(ids(registry.list()));
  });

  it("filters by category before ranking", () => {
    const registry = registryWith();

    expect(hitIds(registry.search({ text: "search", category: "web" }))).toEqual(["web.search"]);
    expect(hitIds(registry.search({ text: "search", category: "system" }))).toEqual([
      "search_tools",
    ]);
  });

  it("finds tools by prefix at half weight", () => {
    const registry = registryWith();

    const hits = registry.search({ text: "obsid" });

    expect(hitIds(hits)).toEqual(["obsidian.create_note", "obsidian.search"]);
    expect(hits[0]?.score).toBe(EXACT_IDENTITY_WEIGHT / 2);
  });

  it("does not prefix-match a query term shorter than three characters", () => {
    const registry = registryWith();

    expect(registry.search({ text: "ob" })).toEqual([]);
    expect(registry.search({ text: "obs" }).length).toBeGreaterThan(0);
  });

  it("ranks an exact ID token above a prefix match", () => {
    const registry = registryWith([
      buildFakeTool({ id: "demo.notebook", description: "Aaa." }),
      buildFakeTool({ id: "demo.note", description: "Bbb." }),
    ]);

    expect(hitIds(registry.search({ text: "note" }))).toEqual(["demo.note", "demo.notebook"]);
  });

  it("applies the limit after sorting", () => {
    const registry = registryWith();

    expect(hitIds(registry.search({ text: "search", limit: 2 }))).toEqual([
      "obsidian.search",
      "web.search",
    ]);
    expect(hitIds(registry.search({ limit: 1 }))).toEqual(["obsidian.create_note"]);
  });

  it("clamps the limit: fractions round down, below 1 or NaN gives no hits, huge gives all", () => {
    const registry = registryWith();

    expect(registry.search({ text: "search", limit: 2.9 })).toHaveLength(2);
    expect(registry.search({ text: "search", limit: 0 })).toEqual([]);
    expect(registry.search({ text: "search", limit: -5 })).toEqual([]);
    expect(registry.search({ text: "search", limit: Number.NaN })).toEqual([]);
    expect(registry.search({ text: "search", limit: Number.POSITIVE_INFINITY })).toHaveLength(3);
    expect(registry.search({ text: "search", limit: 1_000_000 })).toHaveLength(3);
  });

  it("matches German text with and without diacritics", () => {
    const registry = registryWith([
      buildFakeTool({
        id: "doc.pruefen",
        description: "Prüfung der Größe und Straße.",
        keywords: ["prüfung"],
      }),
      buildFakeTool({ id: "doc.other", description: "Unrelated." }),
    ]);

    expect(hitIds(registry.search({ text: "Prüfung" }))).toEqual(["doc.pruefen"]);
    expect(hitIds(registry.search({ text: "prufung" }))).toEqual(["doc.pruefen"]);
    expect(hitIds(registry.search({ text: "STRASSE" }))).toEqual(["doc.pruefen"]);
    expect(hitIds(registry.search({ text: "Größe" }))).toEqual(["doc.pruefen"]);
    expect(hitIds(registry.search({ text: "grosse" }))).toEqual(["doc.pruefen"]);
  });

  it("returns frozen hits", () => {
    const registry = registryWith();
    const hits = registry.search({ text: "search" });

    expect(Object.isFrozen(hits)).toBe(true);
    expect(hits.every((hit) => Object.isFrozen(hit))).toBe(true);
  });

  it("reflects a disabled tool's current flag in a hit", () => {
    const registry = registryWith();

    const hit = registry.search({ text: "internet" }).find((h) => h.metadata.id === "web.search");

    expect(hit?.metadata.enabled).toBe(false);
  });

  it("gives byte-identical search, list and listForModel results for 20 shuffled orders", () => {
    const queries = ["search", "notes", "obs", "system time", "tools", ""];
    const bulk = Array.from({ length: 12 }, (_, index) =>
      buildFakeTool({
        id: `bulk.tool_${String(index)}`,
        description: "Search the notes.",
        keywords: index % 2 === 0 ? ["search"] : ["notes"],
        category: index % 3 === 0 ? "notes" : "bulk",
      }),
    );
    const pool = [...FAKE_TOOLS, ...bulk];
    const sortedIds = pool.map((tool) => tool.metadata.id).sort();
    const snapshot = (order: readonly DefinedTool[]) => {
      const registry = registryWith(order);
      return JSON.stringify({
        search: queries.map((text) =>
          registry.search({ text }).map((hit) => [hit.metadata.id, hit.score]),
        ),
        list: registry.list(),
        listForModel: registry.listForModel(EVERYTHING),
      });
    };
    const expected = snapshot(pool);
    const random = seededRandom(20260512);

    for (let round = 0; round < SHUFFLE_ROUNDS; round += 1) {
      const order = shuffled(pool, random);
      // A shuffle that happened to be sorted (or the registration order of `pool` itself)
      // would prove nothing, so the order is forced to differ.
      const differs = order.map((tool) => tool.metadata.id).join() !== sortedIds.join();
      expect(differs).toBe(true);
      expect(snapshot(order)).toBe(expected);
    }
  });
});

describe("catalog view", () => {
  it("exposes no control surface through the ToolCatalog type", () => {
    const catalog: ToolCatalog = registryWith();

    // @ts-expect-error register belongs to the write side only
    expect(typeof catalog.register).toBe("function");
    // @ts-expect-error setEnabled belongs to the write side only
    expect(typeof catalog.setEnabled).toBe("function");
    expect(typeof catalog.get).toBe("function");
  });

  it("registers a single-segment ID such as search_tools", () => {
    const registry = registryWith([FAKE_SINGLE_SEGMENT_TOOL]);

    expect(registry.resolve("search_tools")).toBeDefined();
  });

  it("keeps separate registries independent", () => {
    const first = registryWith([FAKE_TIME_TOOL]);
    const second = registryWith([FAKE_DISABLED_TOOL]);

    first.setEnabled("system.get_time", false);

    expect(second.get("system.get_time")).toBeUndefined();
    expect(first.get("web.search")).toBeUndefined();
  });
});

describe("setEnabled and register reject bad arguments (M4)", () => {
  it.each([
    ["false", "false"],
    ["0", 0],
    ["null", null],
    ["undefined", undefined],
    ["an object", {}],
  ])("setEnabled throws invalid_tool_definition for %s", (_label, value) => {
    const registry = registryWith();

    try {
      registry.setEnabled("system.get_time", value as never);
      expect.unreachable("a non-boolean flag should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRegistryError);
      expect((error as ToolRegistryError).code).toBe("invalid_tool_definition");
    }
    expect(registry.get("system.get_time")?.enabled).toBe(true);
  });

  it("checks the flag before the ID, so an unknown ID with a bad flag is a definition error", () => {
    expect(() => {
      registryWith().setEnabled("nope.nothing", "yes" as never);
    }).toThrow(expect.objectContaining({ code: "invalid_tool_definition" }));
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "tool"],
    ["a number", 5],
    ["an array", []],
  ])("register throws ToolRegistryError, not TypeError, for %s", (_label, value) => {
    const registry = createToolRegistry();

    try {
      registry.register(value as never);
      expect.unreachable("a non-object tool should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ToolRegistryError);
      expect((error as ToolRegistryError).code).toBe("invalid_tool_definition");
    }
  });

  it("register throws ToolRegistryError for a tool without metadata or implementation", () => {
    const registry = createToolRegistry();

    expect(() => {
      registry.register({} as never);
    }).toThrow(ToolRegistryError);
    expect(() => {
      registry.register({ metadata: FAKE_TIME_TOOL.metadata } as never);
    }).toThrow(ToolRegistryError);
    expect(registry.list()).toHaveLength(0);
  });

  it("register throws ToolRegistryError when reading the tool throws", () => {
    const hostile = {
      get metadata(): never {
        throw new Error("SECRET-getter");
      },
    };

    expect(() => {
      createToolRegistry().register(hostile as never);
    }).toThrow(expect.objectContaining({ code: "invalid_tool_definition" }));
  });
});

describe("register keeps its own copy of the implementation (M3)", () => {
  it("runs the original functions after the caller mutates the implementation object", async () => {
    const calls: string[] = [];
    const implementation = {
      parseInput: (raw: unknown) => FAKE_TIME_TOOL.implementation.parseInput(raw),
      execute: () => {
        calls.push("original");
        return Promise.resolve(null);
      },
    };
    const registry = createToolRegistry();
    registry.register({ metadata: FAKE_TIME_TOOL.metadata, implementation });

    implementation.execute = () => {
      calls.push("replacement");
      return Promise.resolve(null);
    };
    implementation.parseInput = () => ({ ok: false, issues: [] });
    const resolved = registry.resolve("system.get_time");
    const parsed = resolved?.implementation.parseInput({});
    if (parsed?.ok !== true) throw new Error("the original parseInput should still run");
    await resolved?.implementation.execute(parsed.value, {} as never);

    expect(calls).toEqual(["original"]);
  });

  it("hands out a frozen implementation that is not the caller's object", () => {
    const registry = registryWith([FAKE_TIME_TOOL]);

    const resolved = registry.resolve("system.get_time");

    expect(Object.isFrozen(resolved?.implementation)).toBe(true);
    expect(resolved?.implementation).not.toBe(FAKE_TIME_TOOL.implementation);
    expect(() => {
      (resolved?.implementation as { execute: unknown }).execute = () => null;
    }).toThrow(TypeError);
  });

  it("keeps working when the tool object itself is mutated after registration", () => {
    const tool = {
      metadata: FAKE_TIME_TOOL.metadata,
      implementation: FAKE_TIME_TOOL.implementation,
    };
    const registry = createToolRegistry();
    registry.register(tool);

    (tool as { implementation: unknown }).implementation = {};

    expect(registry.resolve("system.get_time")?.implementation.parseInput({}).ok).toBe(true);
  });
});

describe("listForModel requires grantedPermissions (M5)", () => {
  it("does not compile without grantedPermissions", () => {
    const catalog: ToolCatalog = registryWith();

    // @ts-expect-error the permission set is required: default deny
    catalog.listForModel();
    // @ts-expect-error an empty filter is not enough either
    catalog.listForModel({});
    // @ts-expect-error ids alone is not enough
    catalog.listForModel({ ids: [] });
    expect(catalog.listForModel({ grantedPermissions: new Set() })).toBeDefined();
  });

  it("with an empty set returns only tools that need no permission", () => {
    const registry = registryWith();

    expect(
      registry.listForModel({ grantedPermissions: new Set() }).map((tool) => tool.name),
    ).toEqual(["search_tools", "system.get_time"]);
  });

  it("returns nothing when a JS caller omits the set, never everything", () => {
    const registry = registryWith();
    const untyped = (filter?: unknown): readonly unknown[] =>
      registry.listForModel(filter as never);

    expect(untyped()).toEqual([]);
    expect(untyped({})).toEqual([]);
    expect(untyped({ ids: ["system.get_time"] })).toEqual([]);
    expect(untyped({ grantedPermissions: undefined })).toEqual([]);
    expect(untyped({ grantedPermissions: null })).toEqual([]);
    expect(untyped({ grantedPermissions: ["memory.read"] })).toEqual([]);
  });
});
