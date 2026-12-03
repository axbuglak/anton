import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { assertSafeMarkdownDom } from "./assert-safe-markdown.js";
import { PATHOLOGICAL_INPUTS } from "./hostile-corpus.js";
import { parseMarkdown } from "./parse-blocks.js";
import { inspectRendered } from "./render-for-test.js";

afterEach(cleanup);

const PREFIX_RENDER_TIMEOUT_MS = 30_000;

const SAMPLE_DOCUMENT = [
  "# Title with `code` and **bold**",
  "",
  'A paragraph with *emphasis*, a [link](https://example.com/a_(b) "title"), an',
  "![image](https://example.com/i.png) and an unsafe [one](javascript:alert(1)).",
  "",
  "> quoted **text**",
  "> - nested item",
  "",
  "- first",
  "  - second `x`",
  "3. third",
  "",
  "```ts",
  "const html = '<script>alert(1)</script>';",
  "```",
  "",
  "---",
  "Done \\* escaped &amp; <b>raw</b>",
  "",
  "1. **bold _nested em_ end** and ``double `tick` code`` here",
  "2) [label with *em* and `code`](mailto:someone@example.com)",
  "",
  "> > deeper quote with a [dangling](https://example.com",
  "",
  "~~~",
  "unterminated tilde fence",
  "",
  "## Closing ## heading with a ![](javascript:x) and a \\[escaped] bracket",
  "- [ ] task-like item with **unclosed strong and `unclosed code",
  "* star item\n\n+ plus item and a url https://example.com/plain",
  "",
  "Last paragraph &lt;script&gt;alert(1)&lt;/script&gt; <img src=x onerror=alert(1)> end",
].join("\n");

describe("streaming prefixes", () => {
  it("has a sample of the intended size", () => {
    expect(SAMPLE_DOCUMENT.length).toBeGreaterThan(750);
  });

  it("parses every prefix of a mixed document without throwing", () => {
    for (let length = 0; length <= SAMPLE_DOCUMENT.length; length++) {
      expect(() => parseMarkdown(SAMPLE_DOCUMENT.slice(0, length))).not.toThrow();
    }
  });

  // Renders and checks ~800 documents in one test. It is CPU-bound, so the default 5 s limit
  // fails on a loaded machine without any real regression.
  it(
    "renders every prefix safely",
    () => {
      for (let length = 0; length <= SAMPLE_DOCUMENT.length; length++) {
        inspectRendered(SAMPLE_DOCUMENT.slice(0, length), assertSafeMarkdownDom);
      }
    },
    PREFIX_RENDER_TIMEOUT_MS,
  );
});

// Mulberry32: tiny and deterministic, so a failing fuzz string is reproducible from its index.
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const FUZZ_ALPHABET = [
  "*",
  "_",
  "[",
  "]",
  "(",
  ")",
  "!",
  "`",
  ">",
  "-",
  "#",
  "~",
  " ",
  "\n",
  "\\",
  "&",
  "<",
  "1.",
  "http://",
  "https://a.b/",
  "javascript:",
  "mailto:",
  "```",
  "  ",
  "\t",
  "‮",
  "x",
  "ab ",
];
const FUZZ_STRINGS = 2000;
const FUZZ_SEED = 20_261_202;
const MAX_FUZZ_PIECES = 120;

describe("fuzzing", () => {
  it("never throws and always renders safely", () => {
    const random = createRandom(FUZZ_SEED);
    for (let run = 0; run < FUZZ_STRINGS; run++) {
      const pieces = Math.floor(random() * MAX_FUZZ_PIECES);
      let text = "";
      for (let piece = 0; piece < pieces; piece++) {
        text += FUZZ_ALPHABET[Math.floor(random() * FUZZ_ALPHABET.length)] ?? "";
      }
      try {
        inspectRendered(text, assertSafeMarkdownDom);
      } catch (error) {
        throw new Error(`fuzz string #${String(run)} ${JSON.stringify(text)} failed`, {
          cause: error,
        });
      }
    }
  });
});

// Generous: a linear parser needs a few hundred milliseconds here, a quadratic one needs minutes.
const PATHOLOGICAL_BOUND_MS = 2000;

describe("complexity", () => {
  it.each(PATHOLOGICAL_INPUTS.map((entry) => [entry.name, entry.text] as const))(
    "parses %s in bounded time",
    (_name, text) => {
      expect(text.length).toBeGreaterThanOrEqual(90_000);
      const started = performance.now();
      parseMarkdown(text);
      expect(performance.now() - started).toBeLessThan(PATHOLOGICAL_BOUND_MS);
    },
  );

  it("scales roughly linearly: 4x the input costs far less than 16x the time", () => {
    const unit = "*a [b `c ![d](e ";
    const measure = (repeat: number): number => {
      const text = unit.repeat(repeat);
      const started = performance.now();
      parseMarkdown(text);
      return performance.now() - started;
    };
    measure(500); // warm up the JIT
    const small = Math.max(measure(1_500), 1);
    const large = measure(6_000);
    expect(large).toBeLessThan(small * 12 + 50);
  });
});
