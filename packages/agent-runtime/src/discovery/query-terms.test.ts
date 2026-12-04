import { describe, expect, it } from "vitest";
import { expandQueryTerms } from "./query-terms.js";
import { MAX_QUERY_TERMS } from "./types.js";

/** Distinct short words: below the variant length and not stopwords. */
function fillerWords(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) =>
      `x${String.fromCharCode(97 + (index % 26))}${String.fromCharCode(97 + Math.floor(index / 26))}q`,
  );
}

describe("expandQueryTerms", () => {
  it("lowercases, drops stopwords and keeps first-seen order", () => {
    expect(expandQueryTerms("Search my Notes for the Cloud")).toEqual(["search", "notes", "cloud"]);
  });

  it("drops German stopwords", () => {
    expect(expandQueryTerms("suche in meinen Notizen")).toEqual(
      expect.arrayContaining(["suche", "notizen"]),
    );
    expect(expandQueryTerms("suche in meinen Notizen")).not.toContain("meinen");
  });

  it("adds a trimmed German variant so Notizen reaches notiz", () => {
    expect(expandQueryTerms("Notizen")).toContain("notiz");
  });

  it("adds transliterated variants for ae, oe and ue spellings", () => {
    expect(expandQueryTerms("Aenderungen")).toContain("anderungen");
    expect(expandQueryTerms("Büroräume")).toContain("buroraume");
    expect(expandQueryTerms("Moeglichkeiten")).toContain("moglichkeit");
  });

  it("does not add variants for short words", () => {
    expect(expandQueryTerms("tage")).toEqual(["tage"]);
  });

  it("deduplicates", () => {
    expect(expandQueryTerms("notes notes NOTES")).toEqual(["notes"]);
  });

  it("keeps Cyrillic words", () => {
    expect(expandQueryTerms("заметки")).toContain("заметки");
  });

  it("caps the number of terms, keeping the first and last halves of the interleaved list", () => {
    const words = Array.from({ length: 50 }, (_, index) => `wort${String(index)}en`);
    const terms = expandQueryTerms(words.join(" "));
    expect(terms).toHaveLength(MAX_QUERY_TERMS);
    expect(terms.slice(0, 3)).toEqual(["wort0en", "wort0", "wort0e"]);
    expect(terms).toContain("wort49en");
    expect(terms.at(-1)).toBe("wort49e");
  });

  it("is deterministic over a long text", () => {
    const text = fillerWords(60).join(" ");
    expect(expandQueryTerms(text)).toEqual(expandQueryTerms(text));
  });

  it("still finds a German variant for a word early in a long message", () => {
    const words = fillerWords(40);
    words[4] = "notizen";
    const terms = expandQueryTerms(words.join(" "));
    expect(terms.length).toBeLessThanOrEqual(MAX_QUERY_TERMS);
    expect(terms).toContain("notiz");
  });

  it("still finds a German variant for the last word of a long message", () => {
    const words = fillerWords(40);
    words[39] = "notizen";
    const terms = expandQueryTerms(words.join(" "));
    expect(terms.length).toBeLessThanOrEqual(MAX_QUERY_TERMS);
    expect(terms).toContain("notiz");
  });

  it("returns nothing for empty or stopword-only text", () => {
    expect(expandQueryTerms("")).toEqual([]);
    expect(expandQueryTerms("the and of")).toEqual([]);
  });
});
