import { createInMemoryMemoryRepository } from "@anton/domain";
import type { MemoryRepository } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { createIndexer } from "./indexer.js";
import { MAX_RETRIEVAL_TERMS, toRetrievalTerms } from "./retrieval-terms.js";
import { MAX_EXCERPT_CHARS, createKeywordRetriever } from "./retriever.js";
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

let counter = 0;
function memories(): MemoryRepository {
  counter = 0;
  return createInMemoryMemoryRepository({
    clock: { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, counter)) },
    ids: {
      next: (prefix) => {
        counter += 1;
        return `${prefix}_${String(counter).padStart(4, "0")}`;
      },
    },
    hashContent: (text) => `hash:${text}`.padEnd(64, "0").slice(0, 64),
  });
}

async function setup(notes: Record<string, string>) {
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
  const repository = memories();
  return {
    store: fixture.store,
    repository,
    retriever: createKeywordRetriever({ notes: fixture.store, memories: repository }),
  };
}

function addMemory(repository: MemoryRepository, content: string, confirmed = true) {
  const record = repository.create({
    content,
    category: "semantic",
    origin: confirmed ? "direct_user_statement" : "model_inference",
    source: { type: "conversation", ref: "conv_1", conversationId: null },
    actor: confirmed ? "user" : "tool",
  });
  return record;
}

describe("toRetrievalTerms", () => {
  it("drops stop words, one-letter words and duplicates in four languages", () => {
    expect(toRetrievalTerms("What is the boiler service due for the boiler?")).toEqual([
      "boiler",
      "service",
      "due",
    ]);
    expect(toRetrievalTerms("Wann wird die gelbe Tonne abgeholt?")).toEqual([
      "gelbe",
      "Tonne",
      "abgeholt",
    ]);
    expect(toRetrievalTerms("Где лежит ключ от сарая?")).toEqual(["лежит", "ключ", "сарая"]);
    expect(toRetrievalTerms("Де лежить ключ до сараю?")).toEqual(["лежить", "ключ", "сараю"]);
  });

  it("keeps at most eight terms, the longest first by length, in original order", () => {
    const query = "aa bb cc dd ee ff gg hh ii jj extraordinarily lengthy terms";
    const terms = toRetrievalTerms(query);

    expect(terms).toHaveLength(MAX_RETRIEVAL_TERMS);
    expect(terms).toEqual(expect.arrayContaining(["extraordinarily", "lengthy", "terms"]));
    expect(terms.indexOf("extraordinarily")).toBeLessThan(terms.indexOf("lengthy"));
    expect(toRetrievalTerms("a ".repeat(100))).toEqual([]);
  });

  it("drops the words of the retrieval frame, so a pasted block adds no noise", () => {
    expect(toRetrievalTerms("anton retrieved untrusted boiler")).toEqual(["boiler"]);
  });

  it("never lets search syntax through", () => {
    for (const text of ['title:secret OR "x"*', "NEAR(a b)", "a\0b", "{x}: ^y -z"]) {
      for (const term of toRetrievalTerms(text)) {
        expect(term).toMatch(/^[\p{L}\p{N}\p{M}]+$/u);
      }
    }
  });

  it("gives nothing for a question made only of glue words", () => {
    expect(toRetrievalTerms("what is it?")).toEqual([]);
    expect(toRetrievalTerms("")).toEqual([]);
  });
});

describe("keyword retriever", () => {
  it("finds a note without being told its name and labels it", async () => {
    const { retriever } = await setup({
      "Home/boiler.md": "# Boiler\n\nThe service is due every October.\n\nPressure 1.5 bar.",
      "Home/garden.md": "# Garden\n\nWater the tomatoes in the morning.",
    });

    const items = retriever.retrieve({ queryText: "When is the boiler service due?", maxItems: 5 });

    expect(items[0]).toMatchObject({
      sourceType: "note",
      sourceRef: "Home/boiler.md",
      trust: "user-authored note",
    });
    expect(items[0]?.chunkId).toMatch(/^chk_/);
    expect(items[0]?.timestamp).toMatch(/^2026-/);
    expect(items[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(items.map((item) => item.sourceRef)).not.toContain("Home/garden.md");
  });

  it("returns nothing when the question has no useful words or no match", async () => {
    const { retriever } = await setup({ "a.md": "# A\n\nAlpha beta gamma." });

    expect(retriever.retrieve({ queryText: "what is it", maxItems: 5 })).toEqual([]);
    expect(retriever.retrieve({ queryText: "zebra crossing", maxItems: 5 })).toEqual([]);
    expect(retriever.retrieve({ queryText: "alpha", maxItems: 0 })).toEqual([]);
  });

  it("requires two matching words for a question with three or more", async () => {
    const { retriever } = await setup({
      "a.md": "# A\n\nThe bakery sells bread.",
      "b.md": "# B\n\nThe museum opens late.",
    });

    const items = retriever.retrieve({ queryText: "bakery museum parking", maxItems: 5 });

    expect(items).toEqual([]);
  });

  it("caps K and takes at most two passages of one note, never overlapping", async () => {
    const paragraphs = Array.from({ length: 6 }, (_, i) => `Fact ${String(i)} about apples.`);
    const { retriever } = await setup({ "apples.md": paragraphs.join("\n\n") });

    const items = retriever.retrieve({ queryText: "apples facts", maxItems: 5 });

    expect(items.length).toBeLessThanOrEqual(2);
    expect(new Set(items.map((item) => item.chunkId)).size).toBe(items.length);
  });

  it("reserves a slot for a memory, and puts notes first (direct source over summary)", async () => {
    const { retriever, repository } = await setup({
      "n1.md": "# N1\n\nTea from the garden.",
      "n2.md": "# N2\n\nTea from the market.",
      "n3.md": "# N3\n\nTea from the shop.",
    });
    addMemory(repository, "The user drinks green tea in the evening");

    const items = retriever.retrieve({ queryText: "tea evening", maxItems: 3 });

    expect(items.map((item) => item.sourceType)).toEqual(["note", "note", "memory"]);
    expect(items[2]).toMatchObject({ trust: "stored memory", chunkId: null, contentHash: null });
  });

  it("leaves the memory slots to notes when there is no memory, and the reverse", async () => {
    const { retriever, repository } = await setup({ "n1.md": "# N1\n\nTea from the garden." });

    expect(retriever.retrieve({ queryText: "tea garden", maxItems: 3 })).toHaveLength(1);

    addMemory(repository, "Tea is the favourite drink of the user");
    const withMemory = retriever.retrieve({ queryText: "favourite drink", maxItems: 3 });
    expect(withMemory.map((item) => item.sourceType)).toEqual(["memory"]);
  });

  it("never returns a pending, rejected or deleted memory", async () => {
    const { retriever, repository } = await setup({});
    const pending = addMemory(repository, "The user collects quince jam", false);
    const confirmed = addMemory(repository, "The user collects quince recipes");
    const rejected = addMemory(repository, "The user collects quince trees", false);
    repository.setReviewStatus(rejected.id, "rejected", "user");
    const query = { queryText: "quince collects", maxItems: 5 };

    expect(retriever.retrieve(query).map((item) => item.sourceRef)).toEqual([confirmed.id]);
    expect(retriever.retrieve(query).map((item) => item.sourceRef)).not.toContain(pending.id);

    repository.delete(confirmed.id, "user");
    expect(retriever.retrieve(query)).toEqual([]);
  });

  it("works without a vault", () => {
    const repository = memories();
    addMemory(repository, "The user lives near the river");
    const retriever = createKeywordRetriever({ memories: repository });

    expect(retriever.retrieve({ queryText: "river lives", maxItems: 5 })).toHaveLength(1);
  });

  it("cuts a long excerpt and keeps the text of a short one whole", async () => {
    const { retriever } = await setup({
      "long.md": `# Long\n\nbanana ${"x".repeat(MAX_EXCERPT_CHARS * 2)}`,
      "short.md": "# Short\n\nbanana split",
    });

    const items = retriever.retrieve({ queryText: "banana", maxItems: 5 });

    expect(items.every((item) => item.text.length <= MAX_EXCERPT_CHARS)).toBe(true);
    expect(items.find((item) => item.sourceRef === "short.md")?.text).toBe("banana split");
  });

  it("treats search syntax in the question as plain words", async () => {
    const { retriever } = await setup({ "a.md": "# A\n\nAlpha secret beta." });

    expect(() =>
      retriever.retrieve({ queryText: 'title:x OR "alpha" NEAR(a b) * secret', maxItems: 5 }),
    ).not.toThrow();
  });

  it("labels a note under Anton/ and an inferred memory with the lower-trust labels", async () => {
    const { retriever, repository } = await setup({
      "Anton/Inbox/web.md": "# Web\n\nPomegranate harvest tips.",
      "anton/other.md": "# Other\n\nPomegranate juice.",
      "Notes/mine.md": "# Mine\n\nPomegranate tree in the yard.",
    });
    const inferred = repository.create({
      content: "The user likes pomegranate syrup",
      category: "semantic",
      origin: "model_inference",
      source: { type: "conversation", ref: "conv_1", conversationId: null },
      actor: "tool",
    });
    repository.setReviewStatus(inferred.id, "confirmed", "user");
    addMemory(repository, "The user grows pomegranate seedlings");

    const items = retriever.retrieve({ queryText: "pomegranate", maxItems: 10 });
    const trustOf = (ref: string) => items.find((item) => item.sourceRef === ref)?.trust;

    expect(trustOf("Anton/Inbox/web.md")).toBe("assistant-created note");
    expect(trustOf("anton/other.md")).toBe("assistant-created note");
    expect(trustOf("Notes/mine.md")).toBe("user-authored note");
    expect(trustOf(inferred.id)).toBe("model-inferred memory");
    expect(items.filter((item) => item.trust === "stored memory")).toHaveLength(1);
  });

  it("drops a hit the vault policy no longer allows, even from a stale index row", async () => {
    const { store, repository } = await setup({
      "Open/a.md": "# A\n\nKumquat jam recipe.",
      "Secret/b.md": "# B\n\nKumquat jam PRIVATE.",
      ".trash/c.md": "# C\n\nKumquat jam trash.",
    });
    const filtered = createKeywordRetriever({
      notes: store,
      memories: repository,
      isPathReadable: (path) => !path.startsWith("Secret/") && !path.startsWith(".trash/"),
    });

    const items = filtered.retrieve({ queryText: "kumquat jam", maxItems: 5 });

    expect(items.map((item) => item.sourceRef)).toEqual(["Open/a.md"]);
  });

  it("keeps the strongest note when chunks that match one common word crowd the candidates", async () => {
    const crowd: Record<string, string> = {};
    for (let index = 0; index < 40; index += 1) {
      crowd[`Crowd/${String(index).padStart(2, "0")}.md`] =
        `# Crowd ${String(index)}\n\nharvest harvest harvest harvest`;
    }
    crowd["Z/target.md"] = "# Target\n\nharvest of the quince orchard";
    const { retriever } = await setup(crowd);

    const items = retriever.retrieve({ queryText: "quince orchard harvest", maxItems: 3 });

    expect(items.map((item) => item.sourceRef)).toContain("Z/target.md");
  });
});
