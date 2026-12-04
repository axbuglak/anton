import type { Permission } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { selectTools } from "./select-tools.js";
import { SEARCH_TOOLS_ID } from "./types.js";
import type { ToolSelectionQuery } from "./types.js";
import {
  NOTES_TOOLS,
  configOf,
  createRandom,
  fixtureTool,
  registryOf,
  shuffled,
} from "./testing/fixtures.js";

const NO_PERMISSIONS = new Set<Permission>();

function queryOf(
  userText: string,
  grantedPermissions: ReadonlySet<Permission> = NO_PERMISSIONS,
): ToolSelectionQuery {
  return { runId: "run_1", userText, grantedPermissions };
}

function manyTools(count: number, keyword = "alpha") {
  return Array.from({ length: count }, (_, index) =>
    fixtureTool({ id: `tool_${String(index).padStart(3, "0")}`, keywords: [keyword] }),
  );
}

const names = (tools: readonly { name: string }[]): string[] => tools.map((tool) => tool.name);

describe("selectTools: cap", () => {
  it("never exceeds the cap with many matches, essentials and discovered tools", () => {
    const registry = registryOf([...manyTools(40), fixtureTool({ id: SEARCH_TOOLS_ID })]);
    const cfg = configOf({
      maxOffered: 6,
      essentialToolIds: ["tool_030", "tool_031", SEARCH_TOOLS_ID],
    });
    const offered = selectTools(queryOf("alpha"), registry, cfg, ["tool_035", "tool_036"]);
    expect(offered.length).toBeLessThanOrEqual(6);
  });

  it("gives essentials precedence over discovered tools, then matches, under a tight cap", () => {
    const registry = registryOf([
      ...manyTools(10),
      fixtureTool({ id: "zz_essential" }),
      fixtureTool({ id: SEARCH_TOOLS_ID }),
    ]);
    const cfg = configOf({ maxOffered: 3, essentialToolIds: ["zz_essential"] });
    const offered = selectTools(queryOf("alpha"), registry, cfg, ["tool_009"]);
    // essential, then search_tools, then the discovered one; text matches get no room.
    expect(names(offered)).toEqual(["search_tools", "tool_009", "zz_essential"]);
  });

  it("ranks discovered tools before text matches", () => {
    const registry = registryOf([...manyTools(10), fixtureTool({ id: SEARCH_TOOLS_ID })]);
    const cfg = configOf({ maxOffered: 3 });
    const offered = selectTools(queryOf("alpha"), registry, cfg, ["tool_009"]);
    expect(names(offered)).toEqual(["search_tools", "tool_000", "tool_009"]);
  });
});

describe("selectTools: filters", () => {
  it("never offers a disabled tool, even when essential or discovered", () => {
    const registry = registryOf([
      fixtureTool({ id: "off_tool", enabled: false, keywords: ["alpha"] }),
      ...manyTools(20),
      fixtureTool({ id: SEARCH_TOOLS_ID }),
    ]);
    const cfg = configOf({ maxOffered: 5, essentialToolIds: ["off_tool"] });
    const offered = selectTools(queryOf("alpha off_tool"), registry, cfg, ["off_tool"]);
    expect(names(offered)).not.toContain("off_tool");
  });

  it("offers only permissionless tools when nothing is granted", () => {
    const registry = registryOf([
      fixtureTool({ id: "free_tool" }),
      fixtureTool({ id: "files_tool", permissions: ["files.read"] }),
    ]);
    const cfg = configOf({ essentialToolIds: ["files_tool"] });
    expect(names(selectTools(queryOf("files"), registry, cfg, ["files_tool"]))).toEqual([
      "free_tool",
    ]);
  });

  it("offers a permissioned tool once every permission is granted", () => {
    const registry = registryOf([
      fixtureTool({ id: "files_tool", permissions: ["files.read", "files.write"] }),
    ]);
    const cfg = configOf();
    const partly = selectTools(
      queryOf("x", new Set<Permission>(["files.read"])),
      registry,
      cfg,
      [],
    );
    expect(partly).toEqual([]);
    const fully = new Set<Permission>(["files.read", "files.write"]);
    expect(names(selectTools(queryOf("x", fully), registry, cfg, []))).toEqual(["files_tool"]);
  });

  it("does not let ungranted tools use up the cap or hide the all-fit shortcut", () => {
    const registry = registryOf([
      fixtureTool({ id: "free_a" }),
      fixtureTool({ id: "free_b" }),
      ...["l1", "l2", "l3"].map((id) =>
        fixtureTool({ id: id, permissions: ["files.read"], keywords: ["alpha"] }),
      ),
      fixtureTool({ id: SEARCH_TOOLS_ID }),
    ]);
    const cfg = configOf({ maxOffered: 2, essentialToolIds: ["l1", "l2"] });
    expect(names(selectTools(queryOf("alpha"), registry, cfg, ["l3"]))).toEqual([
      "free_a",
      "free_b",
    ]);
  });

  it("hides unhealthy tools through the health hook", () => {
    const registry = registryOf([fixtureTool({ id: "sick" }), fixtureTool({ id: "well" })]);
    const cfg = configOf({
      essentialToolIds: ["sick"],
      isHealthy: (tool) => tool.id !== "sick",
    });
    expect(names(selectTools(queryOf("x"), registry, cfg, ["sick"]))).toEqual(["well"]);
  });
});

describe("selectTools: all-fit shortcut", () => {
  it("offers every tool and omits search_tools when everything fits", () => {
    const registry = registryOf([...manyTools(3), fixtureTool({ id: SEARCH_TOOLS_ID })]);
    const offered = selectTools(queryOf("nothing"), registry, configOf({ maxOffered: 3 }), []);
    expect(names(offered)).toEqual(["tool_000", "tool_001", "tool_002"]);
  });

  it("includes search_tools, within the cap, when something is hidden", () => {
    const registry = registryOf([...manyTools(4), fixtureTool({ id: SEARCH_TOOLS_ID })]);
    const offered = selectTools(queryOf("alpha"), registry, configOf({ maxOffered: 3 }), []);
    expect(offered).toHaveLength(3);
    expect(names(offered)).toContain(SEARCH_TOOLS_ID);
  });

  it("offers nothing extra when search_tools is not registered", () => {
    const registry = registryOf(manyTools(4));
    const offered = selectTools(queryOf("alpha"), registry, configOf({ maxOffered: 3 }), []);
    expect(names(offered)).toEqual(["tool_000", "tool_001", "tool_002"]);
  });
});

describe("selectTools: languages", () => {
  const registry = registryOf([
    ...NOTES_TOOLS,
    ...manyTools(20, "filler"),
    fixtureTool({ id: SEARCH_TOOLS_ID }),
    fixtureTool({
      id: "zametki.find",
      description: "Find notes.",
      keywords: ["заметки"],
    }),
  ]);
  const cfg = configOf({ maxOffered: 4 });

  it("finds the notes tools for a German request", () => {
    const offered = names(selectTools(queryOf("suche in meinen Notizen"), registry, cfg, []));
    expect(offered).toEqual(expect.arrayContaining(["obsidian.search", "obsidian.read"]));
  });

  it("finds the notes tools for an English request", () => {
    const offered = names(selectTools(queryOf("search my notes"), registry, cfg, []));
    expect(offered).toEqual(expect.arrayContaining(["obsidian.search", "obsidian.read"]));
  });

  it("finds a tool through an umlaut-free spelling", () => {
    const umlautRegistry = registryOf([
      fixtureTool({ id: "report.list", keywords: ["übersicht"] }),
      ...manyTools(20),
    ]);
    const offered = names(selectTools(queryOf("Uebersicht"), umlautRegistry, cfg, []));
    expect(offered).toContain("report.list");
  });

  it("finds a tool through a Cyrillic keyword", () => {
    const offered = names(selectTools(queryOf("мои заметки"), registry, cfg, []));
    expect(offered).toContain("zametki.find");
  });
});

describe("selectTools: determinism", () => {
  const tools = [
    ...NOTES_TOOLS,
    ...manyTools(15, "notes"),
    ...manyTools(5, "other").map((_, index) => fixtureTool({ id: `other_${String(index)}` })),
    fixtureTool({ id: SEARCH_TOOLS_ID }),
  ];
  const cfg = configOf({ maxOffered: 6, essentialToolIds: ["clock.now"] });

  it("gives the same list for 100 shuffled registration orders", () => {
    const random = createRandom(2026);
    const reference = names(selectTools(queryOf("notes"), registryOf(tools), cfg, ["other_2"]));
    for (let round = 0; round < 100; round += 1) {
      const registry = registryOf(shuffled(tools, random));
      expect(names(selectTools(queryOf("notes"), registry, cfg, ["other_2"]))).toEqual(reference);
    }
  });

  it("breaks score ties by tool id", () => {
    const registry = registryOf(shuffled(manyTools(10), createRandom(5)));
    const offered = names(selectTools(queryOf("alpha"), registry, configOf({ maxOffered: 3 }), []));
    expect(offered).toEqual(["tool_000", "tool_001", "tool_002"]);
  });

  it("sorts the result by plain code-unit order", () => {
    const registry = registryOf([
      fixtureTool({ id: "b_tool" }),
      fixtureTool({ id: "a_tool" }),
      fixtureTool({ id: "a.tool" }),
    ]);
    expect(names(selectTools(queryOf("x"), registry, configOf(), []))).toEqual([
      "a.tool",
      "a_tool",
      "b_tool",
    ]);
  });
});

describe("selectTools: seeded property test", () => {
  const SEEDS = [1, 7, 42, 1337, 20_260_101];
  const WORDS = ["notes", "mail", "files", "time", "web", "home", "notiz"];

  it.each(SEEDS)("keeps its invariants for seed %i", (seed) => {
    const random = createRandom(seed);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T;
    const permissionPool: Permission[] = ["files.read", "email.read", "memory.read"];
    const tools = Array.from({ length: 30 }, (_, index) =>
      fixtureTool({
        id: `tool_${String(index).padStart(2, "0")}`,
        keywords: [pick(WORDS), pick(WORDS)],
        enabled: random() > 0.2,
        permissions: random() > 0.6 ? [pick(permissionPool)] : [],
      }),
    );
    const registry = registryOf([...tools, fixtureTool({ id: SEARCH_TOOLS_ID })]);
    const granted = new Set<Permission>(random() > 0.5 ? [pick(permissionPool)] : []);

    for (let round = 0; round < 25; round += 1) {
      const maxOffered = 1 + Math.floor(random() * 12);
      const cfg = configOf({
        maxOffered,
        essentialToolIds: [pick(tools).metadata.id, pick(tools).metadata.id],
      });
      const discovered = [pick(tools).metadata.id, pick(tools).metadata.id, "missing"];
      const offered = names(
        selectTools(queryOf(`${pick(WORDS)} ${pick(WORDS)}`, granted), registry, cfg, discovered),
      );

      const eligible = new Set(
        registry.list({ enabledOnly: true, grantedPermissions: granted }).map((tool) => tool.id),
      );
      expect(offered.length).toBeLessThanOrEqual(maxOffered);
      expect(new Set(offered).size).toBe(offered.length);
      expect(offered).toEqual([...offered].sort());
      for (const id of offered) expect(eligible.has(id)).toBe(true);
    }
  });
});
