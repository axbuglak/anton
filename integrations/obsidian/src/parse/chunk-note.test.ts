import { describe, expect, it } from "vitest";
import { chunkNote, parseNote } from "./index.js";

const PATH = "Projects/Plan.md";

function chunks(text: string, maxChars = 200, overlapChars = 30) {
  const parsed = parseNote(text);
  return { parsed, list: chunkNote(parsed, PATH, { maxChars, overlapChars }).chunks };
}

describe("chunkNote", () => {
  it("chunks by heading with the heading path and exact offsets", () => {
    const text =
      "---\ntitle: x\n---\nintro\n# Project\na\n## Plan\nb\n### Risks\nc\n## Other\nd\n# Next\ne\n";
    const { list } = chunks(text);
    expect(list.map((c) => c.headingPathText)).toEqual([
      "",
      "Project",
      "Project > Plan",
      "Project > Plan > Risks",
      "Project > Other",
      "Next",
    ]);
    for (const c of list) expect(text.slice(c.start, c.end)).toBe(c.text);
    expect(list[0]?.text).toBe("intro\n");
  });

  it("handles skipped levels in the heading path", () => {
    const { list } = chunks("# A\nx\n### C\ny\n## B\nz\n");
    expect(list.map((c) => c.headingPath)).toEqual([["A"], ["A", "C"], ["A", "B"]]);
  });

  it("splits long sections with overlap and records it", () => {
    const text = `# Long\n${"Satz eins ist hier. ".repeat(60)}`;
    const { list } = chunks(text);
    expect(list.length).toBeGreaterThan(2);
    for (const c of list.slice(1)) {
      expect(c.overlap).toBeGreaterThan(0);
      expect(c.overlap).toBeLessThanOrEqual(30);
    }
    for (const c of list) expect(c.text.length).toBeLessThanOrEqual(200);
  });

  it("keeps a fenced code block whole when it fits", () => {
    const code = `\`\`\`ts\n${"const a = 1;\n".repeat(10)}\`\`\`\n`;
    const text = `# T\n${"p ".repeat(70)}\n\n${code}tail\n`;
    const { list } = chunks(text, 200, 20);
    const holder = list.filter((c) => c.text.includes("const a"));
    expect(holder).toHaveLength(1);
    expect(holder[0]?.text).toContain(code);
  });

  it("splits an oversized code block rather than failing", () => {
    const text = `# T\n\`\`\`\n${"x = 1\n".repeat(200)}\`\`\`\n`;
    const { list } = chunks(text);
    expect(list.length).toBeGreaterThan(2);
  });

  it("does not split headings inside code fences", () => {
    const { list } = chunks("# A\n```\n# fake\n```\n");
    expect(list).toHaveLength(1);
  });

  it("returns no chunks for empty or frontmatter-only notes", () => {
    expect(chunks("").list).toEqual([]);
    expect(chunks("---\na: b\n---\n").list).toEqual([]);
    expect(chunks("\uFEFF  \n\n").list).toEqual([]);
  });

  it("keeps surrogate pairs intact", () => {
    const text = `# E\n${"😀".repeat(400)}`;
    const { list } = chunks(text, 101, 20);
    for (const c of list) {
      expect(c.text.charCodeAt(0) >= 0xdc00 && c.text.charCodeAt(0) <= 0xdfff).toBe(false);
      expect(c.text.endsWith("\ud83d")).toBe(false);
    }
  });

  it("gives identical ids on two runs and different ids for different paths or offsets", () => {
    const text = `# A\n${"hello world ".repeat(100)}\n# B\nx`;
    const a = chunks(text).list;
    const b = chunks(text).list;
    expect(a.map((c) => c.id)).toEqual(b.map((c) => c.id));
    expect(new Set(a.map((c) => c.id)).size).toBe(a.length);
    const other = chunkNote(parseNote(text), "Other.md", {
      maxChars: 200,
      overlapChars: 30,
    }).chunks;
    expect(other[0]?.id).not.toBe(a[0]?.id);
    expect(a[0]?.id).toMatch(/^chk_[0-9a-f]{32}$/);
  });

  it("works on CRLF text with exact slices", () => {
    const text = "# A\r\nline one\r\n\r\n## B\r\nline two\r\n";
    const { list } = chunks(text);
    expect(list.map((c) => c.headingPathText)).toEqual(["A", "A > B"]);
    for (const c of list) expect(text.slice(c.start, c.end)).toBe(c.text);
  });

  it("chunks only the analyzed part of a huge note", () => {
    const text = `# T\n${"word ".repeat(300000)}`;
    const { parsed, list } = chunks(text, 2000, 100);
    expect(list.at(-1)?.end).toBeLessThanOrEqual(parsed.analyzedEnd);
  });
});

describe("chunkNote regressions", () => {
  it("never emits a chunk that adds no new text before a code block (review case)", () => {
    const text = `# A\r\n${"x".repeat(150)}\r\n\r\n\`\`\`\r\n${"y\r\n".repeat(30)}\`\`\`\r\nend\r\n`;
    const { list } = chunks(text, 100, 25);
    for (let i = 1; i < list.length; i += 1) {
      expect(list[i]?.end).toBeGreaterThan(list[i - 1]?.end ?? 0);
    }
    for (const c of list) expect(text.slice(c.start, c.end)).toBe(c.text);
  });

  it("breaks at CRLF paragraph boundaries", () => {
    const text = `# T\r\n${"a".repeat(60)}\r\n\r\n${"b".repeat(60)}\r\n\r\n${"c".repeat(60)}`;
    const { list } = chunks(text, 120, 0);
    expect(list[0]?.text.endsWith("\r\n\r\n")).toBe(true);
  });

  it("does not split a base character from its combining marks", () => {
    const text = `# T\n${"e\u0301".repeat(300)}`;
    const { list } = chunks(text, 101, 20);
    expect(list.length).toBeGreaterThan(2);
    for (const c of list) expect(/^\p{M}/u.test(c.text)).toBe(false);
  });

  it("is bounded for a 500 KB heading line and 500k empty headings", () => {
    const started = Date.now();
    const long = parseNote(`# ${"h".repeat(500_000)}\nbody`);
    // Over the line cap it is plain text, not a heading.
    expect(long.headings).toEqual([]);
    const medium = parseNote(`# ${"h".repeat(4000)}\nbody`);
    expect(medium.headings[0]?.text.length).toBe(200);
    expect(medium.headings[0]?.end).toBe(4002);
    expect(chunkNote(long, PATH).chunks.length).toBeGreaterThan(0);

    const many = parseNote("#\n".repeat(500_000));
    expect(many.headings.length).toBeLessThanOrEqual(5000);
    expect(many.warnings.map((w) => w.code)).toContain("too_many_headings");
    const result = chunkNote(many, PATH);
    expect(result.chunks.length).toBeLessThanOrEqual(5000);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

// Small seeded generator: no dependency, reproducible failures.
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomNote(rand: () => number): string {
  const words = [
    "alpha",
    "Größe",
    "Привіт",
    "world",
    "😀",
    "#tag",
    "[[Link]]",
    "`code`",
    "e\u0301",
  ];
  const parts: string[] = [];
  if (rand() < 0.3) parts.push("---\ntitle: T\n---");
  const blocks = Math.floor(rand() * 15);
  for (let i = 0; i < blocks; i += 1) {
    const r = rand();
    if (r < 0.25) parts.push(`${"#".repeat(1 + Math.floor(rand() * 6))} Head ${String(i)}`);
    else if (r < 0.4) parts.push(`\`\`\`\n${"code line\n".repeat(Math.floor(rand() * 30))}\`\`\``);
    else {
      const n = Math.floor(rand() * 120);
      parts.push(
        Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(" "),
      );
    }
  }
  return parts.join(rand() < 0.5 ? "\n" : "\r\n\r\n");
}

describe("chunkNote properties", () => {
  it("covers the note, ends strictly increase per section, sizes are bounded", () => {
    const rand = mulberry32(20261208);
    let withOverlap = 0;
    for (let run = 0; run < 300; run += 1) {
      const text = randomNote(rand);
      const maxChars = 100 + Math.floor(rand() * 400);
      const overlapChars = 10 + Math.floor(rand() * 40);
      const parsed = parseNote(text);
      const list = chunkNote(parsed, "N.md", { maxChars, overlapChars }).chunks;
      // Section identity is the number of headings that start at or before the chunk.
      const sectionOf = (offset: number) => parsed.headings.filter((h) => h.start <= offset).length;

      const covered = new Uint8Array(text.length);
      let previous: (typeof list)[number] | undefined;
      for (const c of list) {
        expect(text.slice(c.start, c.end)).toBe(c.text);
        expect(c.start).toBeGreaterThanOrEqual(parsed.bodyStart);
        // Length rule: at most maxChars, or up to 2 x maxChars when a code block is kept whole.
        const hasBlock = parsed.codeBlocks.some((b) => b.start < c.end && b.end > c.start);
        expect(c.text.length).toBeLessThanOrEqual(hasBlock ? maxChars * 2 : maxChars);
        if (c.overlap > 0) withOverlap += 1;
        if (previous && sectionOf(c.start) === sectionOf(previous.start)) {
          expect(c.end).toBeGreaterThan(previous.end);
          expect(c.start).toBeLessThanOrEqual(previous.end);
          expect(c.start).toBe(previous.end - c.overlap);
        }
        covered.fill(1, c.start, c.end);
        previous = c;
      }
      for (let i = parsed.bodyStart; i < parsed.analyzedEnd; i += 1) {
        if (!/\s/.test(text[i] ?? "") && covered[i] !== 1) {
          throw new Error(`run ${String(run)}: offset ${String(i)} not covered`);
        }
      }
    }
    expect(withOverlap).toBeGreaterThan(100);
  });
});
