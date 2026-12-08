import { afterEach, describe, expect, it } from "vitest";
import { createIndexer } from "./indexer.js";
import { createSearchService } from "./search-service.js";
import {
  createFakeVault,
  createIndexFixture,
  paragraphAnalyzer,
  type IndexFixture,
} from "./testing/memory-fixtures.js";

// The tokenizer decision of ADR-0030, written down as tests: unicode61 with remove_diacritics 2.

const open: IndexFixture[] = [];

afterEach(() => {
  for (const fixture of open.splice(0)) fixture.db.close();
});

const NOTES = {
  "de.md": "# Haus\n\nDas Mädchen läuft über die Straße zum Café.",
  "ru.md": "# Заметка\n\nЁлка стоит у реки. ПРИВЕТ мир, йод и ёж.",
  "uk.md": "# Нотатка\n\nПривіт, Київ! Їжак іде до школи.",
  "en.md": "# Notes\n\nThe quick brown fox jumps over the lazy dog.",
};

async function searchOver() {
  const vault = createFakeVault();
  for (const [path, content] of Object.entries(NOTES)) vault.set(path, content);
  const fixture = createIndexFixture();
  open.push(fixture);
  await createIndexer({
    source: vault,
    analyzer: paragraphAnalyzer,
    store: fixture.store,
    yieldControl: () => Promise.resolve(),
  }).rebuildAll();
  const search = createSearchService(fixture.store);
  return (query: string): string[] => search.search(query).map((hit) => hit.path);
}

describe("Cyrillic", () => {
  it.each([
    ["привет", "ru.md"],
    ["ПРИВЕТ", "ru.md"],
    ["Привет", "ru.md"],
    ["заметка", "ru.md"],
    ["привіт", "uk.md"],
    ["ПРИВІТ", "uk.md"],
    ["київ", "uk.md"],
    ["Нотатка", "uk.md"],
  ])("finds %j in %s whatever the case", async (query, path) => {
    expect(await searchOver().then((find) => find(query))).toContain(path);
  });

  it("keeps й, ё, ї and і distinct from their base letters", async () => {
    const find = await searchOver();

    expect(find("йод")).toEqual(["ru.md"]);
    expect(find("иод")).toEqual([]);
    expect(find("ёлка")).toEqual(["ru.md"]);
    expect(find("елка")).toEqual([]);
    expect(find("їжак")).toEqual(["uk.md"]);
    expect(find("ежак")).toEqual([]);
  });

  it("does not match Russian and Ukrainian spellings of one word as the same", async () => {
    const find = await searchOver();

    expect(find("привет")).toEqual(["ru.md"]);
    expect(find("привіт")).toEqual(["uk.md"]);
  });
});

describe("German and Latin diacritics", () => {
  it.each(["Mädchen", "mädchen", "MÄDCHEN", "madchen", "Madchen"])(
    "%j matches Mädchen (ä folds to a)",
    async (query) => {
      expect(await searchOver().then((find) => find(query))).toEqual(["de.md"]);
    },
  );

  it.each([
    ["uber", "über"],
    ["cafe", "Café"],
    ["lauft", "läuft"],
  ])("%j matches %s", async (query) => {
    expect(await searchOver().then((find) => find(query))).toEqual(["de.md"]);
  });

  it("matches ß only as ß: strasse does not find Straße", async () => {
    const find = await searchOver();

    expect(find("Straße")).toEqual(["de.md"]);
    expect(find("STRAßE")).toEqual(["de.md"]);
    expect(find("strasse")).toEqual([]);
  });

  it("does not expand ae, oe, ue to ä, ö, ü", async () => {
    expect(await searchOver().then((find) => find("maedchen"))).toEqual([]);
  });

  it("matches a decomposed query against a precomposed note", async () => {
    // "a" followed by a combining diaeresis. toSearchTerms normalizes to NFC.
    expect(await searchOver().then((find) => find("Mädchen"))).toEqual(["de.md"]);
  });
});

describe("English", () => {
  it("is case-insensitive and exact (no stemming)", async () => {
    const find = await searchOver();

    expect(find("QUICK fox")).toEqual(["en.md"]);
    expect(find("jump")).toEqual([]);
    expect(find("jumps")).toEqual(["en.md"]);
  });
});
