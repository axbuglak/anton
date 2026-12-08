import { describe, expect, it } from "vitest";
import { MAX_ANALYZED_CHARS, parseNote } from "./index.js";

const codes = (text: string) => parseNote(text).warnings.map((w) => w.code);

describe("parseNote", () => {
  it("parses frontmatter, title, tags, links and headings with offsets into the original", () => {
    const text = [
      "---",
      "title: Plan für Q1",
      "tags: [work, 'проєкт']",
      "draft: true",
      "count: 3",
      "---",
      "# Heading One",
      "Text with #inline-tag and [[Other Note]] and [[Note|alias]] and [[Note#Part]].",
      "## Sub",
    ].join("\n");
    const p = parseNote(text);
    expect(p.text).toBe(text);
    expect(p.title).toBe("Plan für Q1");
    expect(p.frontmatter.get("draft")).toBe(true);
    expect(p.frontmatter.get("count")).toBe(3);
    expect(p.tags).toEqual(["work", "проєкт", "inline-tag"]);
    expect(p.links.map((l) => [l.target, l.heading, l.alias])).toEqual([
      ["Other Note", null, null],
      ["Note", null, "alias"],
      ["Note", "Part", null],
    ]);
    for (const l of p.links) expect(text.slice(l.start, l.end)).toMatch(/^\[\[.*\]\]$/);
    expect(p.headings.map((h) => [h.level, h.text])).toEqual([
      [1, "Heading One"],
      [2, "Sub"],
    ]);
    expect(text.slice(p.headings[0]?.start, p.headings[0]?.end)).toBe("# Heading One");
    expect(p.warnings).toEqual([]);
  });

  it("falls back to the first H1 for the title", () => {
    expect(parseNote("intro\n# Mein Titel\n").title).toBe("Mein Titel");
    expect(parseNote("no heading").title).toBeNull();
  });

  it("ignores headings, tags and links inside fenced code and inline code", () => {
    const text = [
      "```md",
      "# not a heading",
      "#nottag [[NotLink]]",
      "```",
      "~~~~",
      "```",
      "# still code",
      "~~~~",
      "`#code [[X]]` and real #tag [[Y]]",
      "# Real",
    ].join("\n");
    const p = parseNote(text);
    expect(p.headings.map((h) => h.text)).toEqual(["Real"]);
    expect(p.tags).toEqual(["tag"]);
    expect(p.links.map((l) => l.target)).toEqual(["Y"]);
    expect(p.codeBlocks).toHaveLength(2);
  });

  it("does not treat links with a heading, numbers or url fragments as tags", () => {
    const p = parseNote("[[Note#Heading]] issue #123 https://a.b/c#frag word#x #ok #Ж/ü");
    expect(p.tags).toEqual(["ok", "Ж/ü"]);
  });

  it("handles skipped heading levels in headings", () => {
    const p = parseNote("# A\n### C\n## B\n####### seven\n#nospace");
    expect(p.headings.map((h) => h.level)).toEqual([1, 3, 2]);
  });

  it("handles empty text, BOM and CRLF", () => {
    expect(parseNote("").warnings).toEqual([]);
    expect(parseNote("").title).toBeNull();
    const text = "\uFEFF---\r\ntitle: Hi\r\ntags:\r\n  - a\r\n- b\r\n---\r\n# H\r\nbody #t\r\n";
    const p = parseNote(text);
    expect(p.title).toBe("Hi");
    expect(p.bodyStart).toBe(text.indexOf("# H"));
    expect(p.headings[0]?.text).toBe("H");
    expect(p.tags).toContain("t");
    expect(p.text).toBe(text);
  });

  it("keeps a note without a closing fence as body and warns", () => {
    const text = "---\ntitle: x\n# Heading";
    const p = parseNote(text);
    expect(codes(text)).toEqual(["frontmatter_unclosed"]);
    expect(p.frontmatter.size).toBe(0);
    expect(p.headings.map((h) => h.text)).toEqual(["Heading"]);
  });

  it.each([
    ["unbalanced quote", 'title: "oops', "frontmatter_invalid"],
    ["unbalanced list", "tags: [a, b", "frontmatter_invalid"],
    ["tab-indented garbage", "\tgarbage", "frontmatter_invalid"],
    ["tag", "run: !!js/function 'function(){}'", "frontmatter_unsupported"],
    ["anchor", "a: &x 1", "frontmatter_unsupported"],
    ["alias", "b: *x", "frontmatter_unsupported"],
    ["nested map", "a:\n  b: c", "frontmatter_unsupported"],
    ["flow map", "a: {b: c}", "frontmatter_unsupported"],
  ])("warns on %s and never throws", (_name, yaml, code) => {
    const p = parseNote(`---\n${yaml}\n---\nbody`);
    expect(p.warnings.map((w) => w.code)).toContain(code);
    expect(p.frontmatter.size).toBe(0);
    expect(p.text).toContain("body");
  });

  it("does not expand billion-laughs aliases or run tags", () => {
    const yaml = [
      "a: &a [x, x, x, x, x, x, x, x, x]",
      "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]",
      "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]",
      "d: !!python/object/apply:os.system [echo]",
    ].join("\n");
    const started = Date.now();
    const p = parseNote(`---\n${yaml}\n---\nok`);
    expect(Date.now() - started).toBeLessThan(500);
    expect(p.frontmatter.size).toBe(0);
    expect(p.warnings.length).toBeGreaterThan(0);
  });

  it("keeps __proto__ keys as plain data", () => {
    const p = parseNote("---\n__proto__: x\n---\n");
    expect(p.frontmatter.get("__proto__")).toBe("x");
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
  });

  it("rejects oversized frontmatter and caps huge notes", () => {
    const big = `---\n${"k: v\n".repeat(20000)}---\nbody`;
    expect(codes(big)).toEqual(["frontmatter_too_large"]);

    const huge = `# T\n${"word ".repeat(MAX_ANALYZED_CHARS / 4)}\n# Tail`;
    const p = parseNote(huge);
    expect(p.warnings.map((w) => w.code)).toContain("note_truncated");
    expect(p.analyzedEnd).toBeLessThanOrEqual(MAX_ANALYZED_CHARS);
    expect(p.headings.map((h) => h.text)).toEqual(["T"]);
    expect(p.text).toBe(huge);
  });

  it("parses scalars, block lists and comments", () => {
    const p = parseNote(
      "---\n# c\ntitle: \"Quoted: yes\" # note\nn: null\nf: 1.5\ntags:\n  - one\n  - 'two'\nempty:\nplain: a b # c\n---\n",
    );
    expect(p.title).toBe("Quoted: yes");
    expect(p.frontmatter.get("n")).toBeNull();
    expect(p.frontmatter.get("f")).toBe(1.5);
    expect(p.frontmatter.get("plain")).toBe("a b");
    expect(p.frontmatter.get("empty")).toBeNull();
    expect(p.tags).toEqual(["one", "two"]);
  });

  it("hashes the exact original text", () => {
    expect(parseNote("a").contentHash).toBe(parseNote("a").contentHash);
    expect(parseNote("a").contentHash).not.toBe(parseNote("a ").contentHash);
  });

  it("handles German, Ukrainian and English mixed text", () => {
    const p = parseNote("# Über uns\nПривіт #мітка [[Нотатка|аліас]] hello\n");
    expect(p.headings[0]?.text).toBe("Über uns");
    expect(p.tags).toEqual(["мітка"]);
    expect(p.links[0]).toMatchObject({ target: "Нотатка", alias: "аліас" });
  });

  it("finishes quickly on pathological single-line inputs of 1 MiB", () => {
    const N = 1024 * 1024;
    const inputs: Record<string, string> = {
      backticks: `a${"`".repeat(N / 2)}${"b".repeat(N / 2)}`,
      spacesHeading: `#${" ".repeat(N)}x`,
      trailingHashes: `# a${" ".repeat(N / 2)}${"#".repeat(10)}x`,
      keySpaces: `---\n${"a".repeat(2)}${" ".repeat(900)}x\n---\n`,
      longKey: `---\n${"k ".repeat(N / 4)}\n---\nbody`,
      manyBrackets: "[[".repeat(N / 2),
      manyHashes: "#a ".repeat(N / 3),
    };
    for (const [name, text] of Object.entries(inputs)) {
      const started = Date.now();
      const p = parseNote(text);
      expect(Date.now() - started, name).toBeLessThan(1000);
      expect(p.text).toBe(text);
    }
  });

  it("treats lines over the cap as plain text and keeps offsets exact", () => {
    const long = `# ${"x".repeat(5000)}`;
    const text = `# First\n${long}\n## Third\nafter [[L]] #t\n`;
    const p = parseNote(text);
    expect(p.headings.map((h) => h.text)).toEqual(["First", "Third"]);
    const third = p.headings[1];
    expect(text.slice(third?.start, third?.end)).toBe("## Third");
    expect(p.links[0]?.start).toBe(text.indexOf("[[L]]"));
    expect(p.tags).toEqual(["t"]);
  });

  it("skips frontmatter lines over the cap with a code-only warning", () => {
    const p = parseNote(`---\ntitle: ok\nbig: ${"v".repeat(2000)}\n---\n`);
    expect(p.frontmatter.get("title")).toBe("ok");
    expect(p.frontmatter.has("big")).toBe(false);
    expect(p.warnings.map((w) => w.code)).toContain("frontmatter_line_too_long");
  });

  it("caps links and tags with a warning", () => {
    const links = parseNote("[[a]]\n".repeat(6000));
    expect(links.links.length).toBe(5000);
    expect(links.warnings.map((w) => w.code)).toContain("too_many_links");
    const tags = parseNote(
      Array.from({ length: 700 }, (_, i) => `#t${"x".repeat(i % 5)}a${String(i)}b`).join("\n"),
    );
    expect(tags.tags.length).toBeLessThanOrEqual(500);
    expect(tags.warnings.map((w) => w.code)).toContain("too_many_tags");
  });

  it("handles tag edge cases, indented code, fences in containers and table links", () => {
    expect(parseNote("(#paren) #ok- #a/ #b/c").tags).toEqual(["ok", "a", "b/c"]);
    const indented = parseNote("para\n\n    #code [[X]]\n\n- item\n    #cont [[Y]]\n");
    expect(indented.tags).toEqual(["cont"]);
    expect(indented.links.map((l) => l.target)).toEqual(["Y"]);
    const boxed = parseNote("> ```\n> # not heading\n> ```\n- ```\n  # nope\n  ```\n# Real");
    expect(boxed.headings.map((h) => h.text)).toEqual(["Real"]);
    const table = parseNote("| [[Note\\|alias]] |");
    expect(table.links[0]).toMatchObject({ target: "Note", alias: "alias" });
  });
});
