import { afterEach, describe, expect, it } from "vitest";
import { createIndexer } from "./indexer.js";
import { MAX_QUERY_TERMS, toSearchTerms } from "./search-query.js";
import {
  MAX_SEARCH_LIMIT,
  MAX_SNIPPET_CHARS,
  cleanSnippet,
  createSearchService,
} from "./search-service.js";
import {
  createFakeVault,
  createIndexFixture,
  paragraphAnalyzer,
  type IndexFixture,
} from "./testing/memory-fixtures.js";

const open: IndexFixture[] = [];

afterEach(() => {
  for (const fixture of open.splice(0)) fixture.db.close();
});

async function indexed(notes: Record<string, string>) {
  const vault = createFakeVault();
  for (const [path, content] of Object.entries(notes)) vault.set(path, content);
  const fixture = createIndexFixture();
  open.push(fixture);
  await createIndexer({
    source: vault,
    analyzer: paragraphAnalyzer,
    store: fixture.store,
    yieldControl: () => Promise.resolve(),
  }).rebuildAll();
  return createSearchService(fixture.store);
}

describe("toSearchTerms", () => {
  it.each([
    ["", []],
    ["   ", []],
    ["***", []],
    ['""', []],
    ["()", []],
    ["hello world", ["hello", "world"]],
    ["a OR b", ["a", "OR", "b"]],
    ["a AND b NOT c", ["a", "AND", "b", "NOT", "c"]],
    ["NEAR(a b)", ["NEAR", "a", "b"]],
    ["NEAR/3", ["NEAR", "3"]],
    ["title:secret", ["title", "secret"]],
    ["{title text}: x", ["title", "text", "x"]],
    ["-a ^b c*", ["a", "b", "c"]],
    ['say "hi" there', ["say", "hi", "there"]],
    ["it's", ["it", "s"]],
    ["a\u0000b", ["a", "b"]],
    ["Hello hello HELLO", ["Hello"]],
    ["Mädchen Київ привіт", ["Mädchen", "Київ", "привіт"]],
    ["日本語 テスト", ["日本語", "テスト"]],
    ["' OR 1=1 --", ["OR", "1"]],
  ])("turns %j into %j", (query, expected) => {
    expect(toSearchTerms(query)).toEqual(expected);
  });

  it("caps the number of terms", () => {
    const query = Array.from({ length: 100 }, (_, index) => `w${String(index)}`).join(" ");

    expect(toSearchTerms(query)).toHaveLength(MAX_QUERY_TERMS);
  });

  it("looks at a bounded prefix of a huge query", () => {
    const huge = "x".repeat(10_000_000);

    const terms = toSearchTerms(huge);

    expect(terms).toHaveLength(1);
    expect(terms[0]?.length).toBeLessThanOrEqual(64);
  });
});

describe("search", () => {
  const NOTES = {
    "garden.md": "# Garden\n\ntomatoes need sun and water\n\nroses prefer shade",
    "kitchen.md": "# Kitchen\n\ntomatoes in a sauce with basil",
    "title:x.md": "# Weird\n\nplain content",
  };

  it("returns path, heading path, snippet and a numeric score", async () => {
    const search = await indexed(NOTES);

    const hits = search.search("roses");

    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ path: "garden.md", title: "Garden", headingPath: "" });
    expect(hits[0]?.snippet).toContain("roses");
    expect(typeof hits[0]?.score).toBe("number");
  });

  it("requires every term", async () => {
    const search = await indexed(NOTES);

    expect(search.search("tomatoes basil").map((hit) => hit.path)).toEqual(["kitchen.md"]);
    expect(search.search("tomatoes unicorn")).toEqual([]);
  });

  it("is deterministic and breaks ties by path and offset", async () => {
    const same = "# T\n\nidentical words here";
    const search = await indexed({ "b.md": same, "a.md": same, "c.md": same });

    const first = search.search("identical");
    const second = search.search("identical");

    expect(first.map((hit) => hit.path)).toEqual(["a.md", "b.md", "c.md"]);
    expect(second).toEqual(first);
  });

  // The title is indexed with every chunk of its note, so each chunk of a titled note matches.
  it("ranks a title match above a body-only match", async () => {
    const search = await indexed({
      "a.md": "# Other\n\nmentions volcano once",
      "b.md": "# Volcano\n\nsome text",
    });

    const paths = search.search("volcano").map((hit) => hit.path);

    expect(paths[0]).toBe("b.md");
    expect(paths.at(-1)).toBe("a.md");
  });

  it("honours the limit and caps it", async () => {
    const notes = Object.fromEntries(
      Array.from({ length: 70 }, (_, index) => [
        `n${String(index).padStart(2, "0")}.md`,
        "# T\n\ncommon",
      ]),
    );
    const search = await indexed(notes);

    expect(search.search("common", 3)).toHaveLength(3);
    expect(search.search("common", 10_000)).toHaveLength(MAX_SEARCH_LIMIT);
    expect(search.search("common", 0)).toHaveLength(1);
    expect(search.search("common", Number.NaN)).toHaveLength(10);
  });

  it("returns nothing for empty and operator-only queries", async () => {
    const search = await indexed(NOTES);

    for (const query of ["", "  ", "*", "()", '""', "\u0000"]) {
      expect(search.search(query)).toEqual([]);
    }
  });

  // Hostile input must never throw (a thrown FTS syntax error would be a 500) and must not
  // act as syntax: `title:x` is the two words "title" and "x", not a column filter.
  it.each([
    '"',
    '""""',
    '" OR "',
    "*",
    "NEAR(",
    "NEAR(a b, 2)",
    "-",
    "a OR b",
    "a AND",
    "title:x",
    "heading_path: garden",
    "{text}: tomatoes",
    "^tomatoes",
    "tomatoes*",
    "(((",
    ")))",
    "a\u0000b",
    "x".repeat(100_000),
    "tomatoes ".repeat(1000),
    "'; DROP TABLE notes; --",
    "\\",
    "%_",
    "\u{1F600}",
    "\uD800",
  ])("is safe for the hostile query %j", async (query) => {
    const search = await indexed(NOTES);

    expect(() => search.search(query)).not.toThrow();
  });

  it("does not treat a column filter as syntax", async () => {
    const search = await indexed(NOTES);

    // As a filter, `title:Garden` would match garden.md. As words, no chunk holds both.
    expect(search.search("title:Garden")).toEqual([]);
    expect(search.search("tomatoes OR roses").map((hit) => hit.path)).toEqual([]);
  });

  it("leaves the tables intact after an injection attempt", async () => {
    const vault = createFakeVault();
    vault.set("a.md", "# A\n\nhello");
    const fixture = createIndexFixture();
    open.push(fixture);
    await createIndexer({
      source: vault,
      analyzer: paragraphAnalyzer,
      store: fixture.store,
      yieldControl: () => Promise.resolve(),
    }).rebuildAll();

    createSearchService(fixture.store).search("'); DROP TABLE notes; --");

    expect(fixture.store.list()).toHaveLength(1);
  });
});

describe("cleanSnippet", () => {
  it("flattens whitespace and control characters", () => {
    expect(cleanSnippet("a\n\n\tb\u0000c‮d")).toBe("a b c d");
  });

  it("bounds the length and never splits a surrogate pair", () => {
    const text = "\u{1F600}".repeat(MAX_SNIPPET_CHARS);

    const cleaned = cleanSnippet(text);

    expect(cleaned.length).toBeLessThanOrEqual(MAX_SNIPPET_CHARS + 1);
    expect(cleaned.endsWith("…")).toBe(true);
    expect(cleaned.slice(0, -1)).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it("keeps markup as inert text", () => {
    expect(cleanSnippet("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
  });
});
