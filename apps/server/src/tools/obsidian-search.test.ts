import { toolContractChecks } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import type { JsonValue } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOTE_TRUST_LABEL,
  OBSIDIAN_SEARCH_MAX_LIMIT,
  OBSIDIAN_SEARCH_MAX_QUERY_LENGTH,
  OBSIDIAN_SEARCH_TOOL_ID,
  createObsidianSearchTool,
} from "./obsidian-search.js";
import { createVaultFixture } from "./obsidian-fixtures.test-support.js";
import type { VaultFixture } from "./obsidian-fixtures.test-support.js";

const NOTES = {
  "Garden.md": "# Garden\n\nTomatoes need sun.\n\n## Roses\n\nRoses prefer shade.",
  "Notes/Plan.md": "# Plan\n\nBuy tomatoes and plan the roses.",
  "Secret/Diary.md": "# Diary\n\nTomatoes secret diary entry.",
  ".obsidian/config.md": "tomatoes in the app config",
  ".trash/Old.md": "tomatoes in the trash",
};

const open: VaultFixture[] = [];
afterEach(async () => {
  for (const fixture of open.splice(0)) await fixture.close();
});

async function setup(excluded: string[] = []) {
  const fixture = await createVaultFixture(NOTES, excluded);
  open.push(fixture);
  return createObsidianSearchTool(fixture.memory);
}

async function run(tool: DefinedTool, raw: unknown): Promise<JsonValue> {
  const parsed = tool.implementation.parseInput(raw);
  if (!parsed.ok) throw new Error("input rejected");
  return tool.implementation.execute(parsed.value, {
    runId: "run_1",
    conversationId: "conv_1",
    signal: new AbortController().signal,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    clock: { now: () => new Date(0) },
  });
}

function pathsOf(result: JsonValue): string[] {
  const results = (result as { results: { path: string }[] }).results;
  return results.map((hit) => hit.path);
}

describe(OBSIDIAN_SEARCH_TOOL_ID, () => {
  it("declares risk low and the memory.read permission", async () => {
    const tool = await setup();
    expect(tool.metadata.risk).toBe("low");
    expect(tool.metadata.permissions).toEqual(["memory.read"]);
  });

  it("returns path, heading path, snippet and score, labelled as a user-authored note", async () => {
    const tool = await setup();
    const result = (await run(tool, { query: "roses", limit: 5 })) as {
      trust: string;
      results: Record<string, unknown>[];
    };
    expect(result.trust).toBe(NOTE_TRUST_LABEL);
    expect(result.results.length).toBeGreaterThan(0);
    for (const hit of result.results) {
      expect(Object.keys(hit).sort()).toEqual(["headingPath", "path", "score", "snippet", "title"]);
    }
  });

  it("never returns .obsidian, .trash or an OBSIDIAN_EXCLUDE folder", async () => {
    const tool = await setup(["Secret"]);
    const paths = pathsOf(await run(tool, { query: "tomatoes" }));
    expect(paths.sort()).toEqual(["Garden.md", "Notes/Plan.md"]);
  });

  it.each([
    'tomatoes" OR 1=1 --',
    "title:garden*",
    "NEAR(a b)",
    "\0\0",
    "'; DROP TABLE notes; --",
    "((((",
    "../../etc/passwd",
  ])("stays safe with the hostile query %j", async (query) => {
    const tool = await setup();
    const result = await run(tool, { query });
    expect(Array.isArray((result as { results: unknown }).results)).toBe(true);
  });

  it("gives an empty result list for a query with no usable words", async () => {
    const tool = await setup();
    expect(await run(tool, { query: "***" })).toMatchObject({ count: 0, results: [] });
  });

  it.each([
    [{ query: "" }],
    [{ query: "a".repeat(OBSIDIAN_SEARCH_MAX_QUERY_LENGTH + 1) }],
    [{ query: "a", limit: 0 }],
    [{ query: "a", limit: OBSIDIAN_SEARCH_MAX_LIMIT + 1 }],
    [{ query: "a", limit: 1.5 }],
    [{ query: "a", extra: true }],
    [{}],
  ])("rejects the arguments %j", async (raw) => {
    const tool = await setup();
    expect(tool.implementation.parseInput(raw).ok).toBe(false);
  });

  describe("contract", () => {
    it("passes the shared tool contract checks", async () => {
      const tool = await setup();
      for (const check of toolContractChecks(tool, {
        validInput: { query: "tomatoes" },
        invalidInputs: [{ query: "" }, { query: "zzqq", surplusKey: 1 }, { limit: 3 }],
      })) {
        await check.run();
      }
    });
  });
});
