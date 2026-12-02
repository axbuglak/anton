import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { assertSafeMarkdownDom } from "./assert-safe-markdown.js";
import { renderMarkdown } from "./render-for-test.js";

afterEach(cleanup);

function html(text: string): string {
  const container = renderMarkdown(text);
  assertSafeMarkdownDom(container);
  // Test-only read of the rendered markup to compare it with a fixed expectation.
  // eslint-disable-next-line no-restricted-syntax
  return container.innerHTML;
}

describe("rendered output", () => {
  it("maps headings to h3..h6", () => {
    expect(html("# a\n\n## b\n\n### c\n\n#### d")).toBe(
      '<div class="markdown"><h3>a</h3><h4>b</h4><h5>c</h5><h6>d</h6></div>',
    );
  });

  it("renders strong, em, code and breaks", () => {
    expect(html("**a** *b* `c`\nd")).toBe(
      '<div class="markdown"><p><strong>a</strong> <em>b</em> <code>c</code><br>d</p></div>',
    );
  });

  it("renders a code block with a language, focusable and labelled", () => {
    const container = renderMarkdown("```ts\nconst a = 1;\n```");
    const pre = container.querySelector("pre");
    expect(pre?.getAttribute("tabindex")).toBe("0");
    expect(pre?.getAttribute("aria-label")).toBe("Code block");
    expect(pre?.querySelector("code")?.getAttribute("data-language")).toBe("ts");
    expect(pre?.textContent).toBe("const a = 1;");
  });

  it("renders an unterminated fence as an open code block while streaming", () => {
    const container = renderMarkdown("Here:\n\n```js\nconst a = ");
    expect(container.querySelector("pre code")?.textContent).toBe("const a = ");
  });

  it("omits data-language when there is none", () => {
    const container = renderMarkdown("```\nx\n```");
    expect(container.querySelector("code")?.hasAttribute("data-language")).toBe(false);
  });

  it("renders lists with their start", () => {
    expect(html("- a\n- b")).toBe(
      '<div class="markdown"><ul><li><p>a</p></li><li><p>b</p></li></ul></div>',
    );
    expect(renderMarkdown("7. a").querySelector("ol")?.getAttribute("start")).toBe("7");
  });

  it("renders a blockquote and a rule", () => {
    expect(html("> q\n\n---")).toBe(
      '<div class="markdown"><blockquote><p>q</p></blockquote><hr></div>',
    );
  });

  it("gives a safe link the required attributes", () => {
    const anchor = renderMarkdown("[a](https://example.com/x)").querySelector("a");
    expect(anchor?.getAttribute("href")).toBe("https://example.com/x");
    expect(anchor?.getAttribute("title")).toBe("https://example.com/x");
    expect(anchor?.getAttribute("target")).toBe("_blank");
    expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(anchor?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("renders input over the size limit as one plain preformatted block of text", () => {
    const text = "<script>alert(1)</script> **x**\n".repeat(40_000);
    expect(text.length).toBeGreaterThan(1_000_000);
    const container = renderMarkdown(text);
    assertSafeMarkdownDom(container);
    expect(container.querySelectorAll("pre.plain-text")).toHaveLength(1);
    expect(container.querySelector("pre.plain-text")?.textContent).toBe(text);
    expect(container.querySelectorAll("*")).toHaveLength(2);
  });
});
