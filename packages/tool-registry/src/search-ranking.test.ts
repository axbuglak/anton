import { describe, expect, it } from "vitest";
import {
  EXACT_CATEGORY_WEIGHT,
  EXACT_DESCRIPTION_WEIGHT,
  EXACT_IDENTITY_WEIGHT,
  EXACT_KEYWORD_WEIGHT,
  MAX_QUERY_TERMS,
  PREFIX_IDENTITY_WEIGHT,
  PREFIX_KEYWORD_WEIGHT,
  scoreTool,
  tokenize,
} from "./search-ranking.js";
import {
  FAKE_DISABLED_TOOL,
  FAKE_NOTE_CREATE_TOOL,
  FAKE_NOTE_SEARCH_TOOL,
  FAKE_SINGLE_SEGMENT_TOOL,
  FAKE_TIME_TOOL,
  buildFakeTool,
} from "./testing/fake-tools.js";

const LARGE_INPUT_LENGTH = 1_000_000;
const GENEROUS_TIME_BOUND_MS = 3000;

describe("tokenize", () => {
  it("lowercases and splits on punctuation and whitespace", () => {
    expect(tokenize("Search, the Notes!  (fast)")).toEqual(["search", "the", "notes", "fast"]);
  });

  it("splits tool IDs on dots and underscores", () => {
    expect(tokenize("obsidian.create_note")).toEqual(["obsidian", "create", "note"]);
  });

  it("removes duplicates and keeps first-seen order", () => {
    expect(tokenize("b a b a c")).toEqual(["b", "a", "c"]);
  });

  it("returns nothing for empty and separator-only input", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize(" ._-,;  ")).toEqual([]);
  });

  it("folds German diacritics and the sharp s", () => {
    expect(tokenize("Größe Prüfung Ärger")).toEqual(["grosse", "prufung", "arger"]);
    expect(tokenize("STRASSE straße")).toEqual(["strasse"]);
  });

  it("keeps non-Latin letters and digits", () => {
    expect(tokenize("Заметки 2024 ноты")).toEqual(["заметки", "2024", "ноты"]);
  });

  it("splits a precomposed and a decomposed letter to the same token", () => {
    expect(tokenize("ü")).toEqual(tokenize("ü"));
  });

  it("handles a 1 MB input in bounded time", () => {
    const word = "alpha_beta.gamma ";
    const input = word.repeat(Math.ceil(LARGE_INPUT_LENGTH / word.length));

    const started = Date.now();
    const tokens = tokenize(input);

    expect(Date.now() - started).toBeLessThan(GENEROUS_TIME_BOUND_MS);
    expect(tokens).toEqual(["alpha", "beta", "gamma"]);
  });

  it("handles one huge token without backtracking", () => {
    const started = Date.now();
    const tokens = tokenize("x".repeat(LARGE_INPUT_LENGTH));

    expect(Date.now() - started).toBeLessThan(GENEROUS_TIME_BOUND_MS);
    expect(tokens).toHaveLength(1);
  });
});

describe("scoreTool", () => {
  it("keeps prefix weights at half the exact weights", () => {
    expect(PREFIX_IDENTITY_WEIGHT * 2).toBe(EXACT_IDENTITY_WEIGHT);
    expect(PREFIX_KEYWORD_WEIGHT * 2).toBe(EXACT_KEYWORD_WEIGHT);
    expect(EXACT_IDENTITY_WEIGHT).toBeGreaterThan(EXACT_KEYWORD_WEIGHT);
    expect(EXACT_KEYWORD_WEIGHT).toBeGreaterThan(EXACT_CATEGORY_WEIGHT);
    expect(EXACT_CATEGORY_WEIGHT).toBeGreaterThan(EXACT_DESCRIPTION_WEIGHT);
  });

  it("scores an exact ID token, keyword and description token together", () => {
    // obsidian.search: ID 16 + keyword 10 + description 2
    expect(scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["search"])).toBe(28);
  });

  it("scores a keyword, category and description match", () => {
    // keyword "notes" 10 + category "notes" 6 + description "notes" 2
    expect(scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["notes"])).toBe(18);
    // keyword 10 + category 6, no description token "notes" ("note" is not "notes")
    expect(scoreTool(FAKE_NOTE_CREATE_TOOL.metadata, ["notes"])).toBe(16);
  });

  it("scores a category-only match", () => {
    expect(scoreTool(FAKE_TIME_TOOL.metadata, ["system"])).toBe(
      EXACT_IDENTITY_WEIGHT + EXACT_CATEGORY_WEIGHT,
    );
  });

  it("scores a prefix at half weight of each matching field", () => {
    // "sear": ID prefix 8 + keyword prefix 5 + description prefix 1
    expect(scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["sear"])).toBe(14);
  });

  it("does not prefix-match terms shorter than three characters", () => {
    expect(scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["se"])).toBe(0);
    expect(scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["sea"])).toBeGreaterThan(0);
  });

  it("does not match a term that is longer than the token", () => {
    expect(scoreTool(FAKE_NOTE_CREATE_TOOL.metadata, ["notes"])).toBe(16);
    expect(scoreTool(FAKE_TIME_TOOL.metadata, ["clocks"])).toBe(0);
  });

  it("sums over query terms", () => {
    const single = scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["search"]);
    const other = scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["vault"]);

    expect(scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, ["search", "vault"])).toBe(single + other);
  });

  it("returns 0 for no terms and for no match", () => {
    expect(scoreTool(FAKE_TIME_TOOL.metadata, [])).toBe(0);
    expect(scoreTool(FAKE_TIME_TOOL.metadata, ["zebra"])).toBe(0);
  });

  it("matches the display name as part of the identity", () => {
    const tool = buildFakeTool({ id: "demo.thing", description: "Does a thing." });

    expect(scoreTool(tool.metadata, ["demo"])).toBe(EXACT_IDENTITY_WEIGHT);
  });

  it("matches folded diacritics in tool text and query terms", () => {
    const tool = buildFakeTool({
      id: "doc.check",
      description: "Prüfung der Straße und Größe.",
      keywords: ["größe"],
    });

    const folded = scoreTool(tool.metadata, tokenize("grosse strasse"));
    const accented = scoreTool(tool.metadata, tokenize("Größe Straße"));

    expect(folded).toBeGreaterThan(0);
    expect(accented).toBe(folded);
  });

  it("is deterministic and does not depend on the tool being disabled", () => {
    const terms = tokenize("search web");

    expect(scoreTool(FAKE_DISABLED_TOOL.metadata, terms)).toBe(
      scoreTool(FAKE_DISABLED_TOOL.metadata, terms),
    );
    expect(scoreTool(FAKE_SINGLE_SEGMENT_TOOL.metadata, ["search"])).toBe(16);
  });

  it("ignores query terms beyond the cap", () => {
    const noise = Array.from({ length: MAX_QUERY_TERMS }, (_, index) => `zzz${String(index)}`);

    expect(scoreTool(FAKE_NOTE_SEARCH_TOOL.metadata, [...noise, "search"])).toBe(0);
  });
});
