import { describe, expect, it } from "vitest";
import { MAX_BLOCKS, MAX_MARKDOWN_CHARS, MAX_NESTING } from "./limits.js";
import { parseMarkdown } from "./parse-blocks.js";
import type { Block, Inline } from "./types.js";

function only(text: string): Block {
  const blocks = parseMarkdown(text);
  expect(blocks).toHaveLength(1);
  return blocks[0] as Block;
}

function inlinesOf(text: string): readonly Inline[] {
  const block = only(text);
  if (block.type !== "paragraph") throw new Error(`expected a paragraph, got ${block.type}`);
  return block.children;
}

describe("block structure", () => {
  it("returns no blocks for blank input", () => {
    expect(parseMarkdown("")).toEqual([]);
    expect(parseMarkdown(" \n\n \t\n")).toEqual([]);
  });

  it.each([
    ["# a", 3],
    ["## a", 4],
    ["### a", 5],
    ["#### a", 6],
    ["##### a", 6],
    ["###### a", 6],
  ] as const)("maps %s to h%i", (text, level) => {
    expect(only(text)).toMatchObject({ type: "heading", level });
  });

  it.each(["#a", "####### a", "#", "# "])("does not treat %j as a heading", (text) => {
    expect(parseMarkdown(text).every((block) => block.type !== "heading")).toBe(true);
  });

  it("drops closing hashes from a heading", () => {
    expect(only("## Title ##")).toMatchObject({
      type: "heading",
      children: [{ type: "text", text: "Title" }],
    });
  });

  it("separates paragraphs with a blank line and joins lines with a break", () => {
    const blocks = parseMarkdown("one\ntwo\n\nthree");
    expect(blocks).toHaveLength(2);
    expect(inlinesOf("one\ntwo")).toEqual([
      { type: "text", text: "one" },
      { type: "br" },
      { type: "text", text: "two" },
    ]);
  });

  it.each(["---", "***", "___", "- - -", "*****"])("parses %j as a thematic break", (text) => {
    expect(only(text)).toEqual({ type: "hr" });
  });

  it("keeps tables, indented code and setext headings as paragraph text", () => {
    expect(only("| a | b |\n|---|---|\n| 1 | 2 |").type).toBe("paragraph");
    expect(only("    indented").type).toBe("paragraph");
    expect(parseMarkdown("Title\n===")[0]?.type).toBe("paragraph");
  });

  it("normalizes CRLF line endings", () => {
    expect(parseMarkdown("a\r\n\r\nb")).toHaveLength(2);
  });
});

describe("fenced code", () => {
  it("keeps the language and the content verbatim", () => {
    expect(only("```ts\nconst a = *1*;\n  x\n```")).toEqual({
      type: "code",
      language: "ts",
      text: "const a = *1*;\n  x",
    });
  });

  it("runs an unterminated fence to the end of the input", () => {
    expect(only("```python\nprint(1)\nprint(2)")).toEqual({
      type: "code",
      language: "python",
      text: "print(1)\nprint(2)",
    });
  });

  it("renders an open fence with no content so far", () => {
    expect(only("```")).toEqual({ type: "code", language: null, text: "" });
  });

  it("closes only with the same character and at least the opening length", () => {
    expect(only("````\n```\nstill code\n````")).toMatchObject({ text: "```\nstill code" });
    expect(only("~~~\n```\nx\n~~~")).toMatchObject({ text: "```\nx" });
  });

  it("drops a language that is not a plain identifier", () => {
    expect(only('```"><script>\nx\n```')).toMatchObject({ language: null });
    expect(only(`\`\`\`${"a".repeat(33)}\nx\n\`\`\``)).toMatchObject({ language: null });
    expect(only("```c++\nx\n```")).toMatchObject({ language: "c++" });
  });

  it("continues with blocks after the closing fence", () => {
    expect(parseMarkdown("```\na\n```\ntext").map((block) => block.type)).toEqual([
      "code",
      "paragraph",
    ]);
  });
});

describe("blockquotes", () => {
  it("parses nested content", () => {
    expect(only("> # a\n> b")).toMatchObject({
      type: "blockquote",
      children: [{ type: "heading" }, { type: "paragraph" }],
    });
  });

  it("continues a quoted paragraph on an unmarked line", () => {
    expect(only("> a\nb")).toMatchObject({ type: "blockquote", children: [{ type: "paragraph" }] });
  });

  it("ends the quote at a blank line", () => {
    expect(parseMarkdown("> a\n\nb").map((block) => block.type)).toEqual([
      "blockquote",
      "paragraph",
    ]);
  });

  it("stops recognising quotes below the nesting limit", () => {
    function depthOf(block: Block): number {
      return block.type === "blockquote" ? 1 + Math.max(0, ...block.children.map(depthOf)) : 0;
    }
    const block = only("> ".repeat(MAX_NESTING + 5) + "x");
    expect(depthOf(block)).toBe(MAX_NESTING);
  });
});

describe("lists", () => {
  it.each(["-", "*", "+"])("parses an unordered list with %s", (marker) => {
    expect(only(`${marker} a\n${marker} b`)).toMatchObject({
      type: "list",
      ordered: false,
      items: [[{ type: "paragraph" }], [{ type: "paragraph" }]],
    });
  });

  it("parses ordered lists with . and ) and keeps the start", () => {
    expect(only("3. a\n4. b")).toMatchObject({ ordered: true, start: 3 });
    expect(only("1) a\n2) b")).toMatchObject({ ordered: true, start: 1 });
    expect(only("0. a")).toMatchObject({ start: 0 });
  });

  it("clamps the start of an ordered list", () => {
    expect(only("999999999. a")).toMatchObject({ start: 999_999_999 });
    expect(parseMarkdown("1234567890. a")[0]?.type).toBe("paragraph");
  });

  it("nests by indentation", () => {
    const list = only("- a\n  - b\n    - c\n- d");
    expect(list).toMatchObject({ type: "list" });
    if (list.type !== "list") return;
    expect(list.items).toHaveLength(2);
    expect(list.items[0]?.[1]).toMatchObject({ type: "list" });
  });

  it("caps the depth of nested lists and keeps the rest as text", () => {
    function depthOf(block: Block): number {
      if (block.type !== "list") return 0;
      return 1 + Math.max(0, ...block.items.flat().map(depthOf));
    }
    const text = Array.from({ length: 20 }, (_, i) => `${"  ".repeat(i)}- x${String(i)}`).join(
      "\n",
    );
    const blocks = parseMarkdown(text);
    expect(Math.max(...blocks.map(depthOf))).toBe(MAX_NESTING);
    expect(JSON.stringify(blocks)).toContain("x19");
  });

  it("keeps text lines that follow an item inside it", () => {
    expect(only("- a\nb")).toMatchObject({ items: [[{ type: "paragraph" }]] });
  });

  it("treats a year-like number as text, not as a list that interrupts a paragraph", () => {
    expect(parseMarkdown("It was\n2024. Great year").map((block) => block.type)).toEqual([
      "paragraph",
    ]);
  });
});

describe("limits", () => {
  it("renders input over the size limit as one plain block", () => {
    const text = "# not a heading\n".repeat(MAX_MARKDOWN_CHARS / 8);
    expect(text.length).toBeGreaterThan(MAX_MARKDOWN_CHARS);
    expect(parseMarkdown(text)).toEqual([{ type: "plain", text }]);
  });

  it("still parses input exactly at the size limit", () => {
    expect(only("a".repeat(MAX_MARKDOWN_CHARS)).type).toBe("paragraph");
  });

  it("turns the blocks past the cap into one plain block", () => {
    const blocks = parseMarkdown("---\n".repeat(MAX_BLOCKS + 50));
    expect(blocks).toHaveLength(MAX_BLOCKS + 1);
    expect(blocks.at(-1)).toMatchObject({ type: "plain" });
  });
});

describe("inline", () => {
  it("parses strong, emphasis and code", () => {
    expect(inlinesOf("**a** *b* __c__ _d_ `e`")).toEqual([
      { type: "strong", children: [{ type: "text", text: "a" }] },
      { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "b" }] },
      { type: "text", text: " " },
      { type: "strong", children: [{ type: "text", text: "c" }] },
      { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "d" }] },
      { type: "text", text: " " },
      { type: "code", text: "e" },
    ]);
  });

  it("nests emphasis inside strong", () => {
    expect(inlinesOf("**a *b***")).toEqual([
      {
        type: "strong",
        children: [
          { type: "text", text: "a " },
          { type: "em", children: [{ type: "text", text: "b" }] },
        ],
      },
    ]);
  });

  it("leaves unclosed and spaced delimiters literal", () => {
    expect(inlinesOf("**a")).toEqual([{ type: "text", text: "**a" }]);
    expect(inlinesOf("a * b * c")).toEqual([{ type: "text", text: "a * b * c" }]);
    expect(inlinesOf("*a *")).toEqual([{ type: "text", text: "*a *" }]);
  });

  it("does not emphasise an underscore inside a word", () => {
    expect(inlinesOf("snake_case_name")).toEqual([{ type: "text", text: "snake_case_name" }]);
  });

  it("closes a code span only at a run of the same length", () => {
    expect(inlinesOf("`` a ` b ``")).toEqual([{ type: "code", text: "a ` b" }]);
    expect(inlinesOf("`a")).toEqual([{ type: "text", text: "`a" }]);
    expect(inlinesOf("``a`")).toEqual([{ type: "text", text: "``a`" }]);
  });

  it("does not parse emphasis inside code", () => {
    expect(inlinesOf("`*a*`")).toEqual([{ type: "code", text: "*a*" }]);
  });

  it("handles backslash escapes of ASCII punctuation only", () => {
    expect(inlinesOf("\\*a\\* \\q \\\\")).toEqual([{ type: "text", text: "*a* \\q \\" }]);
  });

  it("parses a link, drops its title and parses its label", () => {
    expect(inlinesOf('[**a**](https://example.com "t")')).toEqual([
      {
        type: "link",
        href: "https://example.com",
        children: [{ type: "strong", children: [{ type: "text", text: "a" }] }],
      },
    ]);
  });

  it("allows balanced parentheses in a destination", () => {
    expect(inlinesOf("[a](https://example.com/x_(y))")).toEqual([
      { type: "link", href: "https://example.com/x_(y)", children: [{ type: "text", text: "a" }] },
    ]);
  });

  it("does not nest links in a label", () => {
    const links = JSON.stringify(inlinesOf("[[a](https://a.example)](https://b.example)"));
    expect(links.match(/"type":"link"/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("turns an image into a link whose label is the alt text", () => {
    expect(inlinesOf("![a pic](https://example.com/x.png)")).toEqual([
      {
        type: "link",
        href: "https://example.com/x.png",
        children: [{ type: "text", text: "a pic" }],
      },
    ]);
  });

  it("leaves HTML, entities and bare URLs as literal text", () => {
    expect(inlinesOf("<b>x</b> &amp; https://example.com")).toEqual([
      { type: "text", text: "<b>x</b> &amp; https://example.com" },
    ]);
  });
});
