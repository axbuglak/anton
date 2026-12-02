import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { assertSafeMarkdownDom } from "./assert-safe-markdown.js";
import { HOSTILE_CORPUS } from "./hostile-corpus.js";
import { Markdown } from "./Markdown.js";
import { parseMarkdown } from "./parse-blocks.js";
import { inspectRendered, renderMarkdown } from "./render-for-test.js";

afterEach(cleanup);

describe("hostile corpus", () => {
  it("has the expected breadth", () => {
    expect(HOSTILE_CORPUS.length).toBeGreaterThan(100);
    expect(new Set(HOSTILE_CORPUS.map((entry) => entry.name)).size).toBe(HOSTILE_CORPUS.length);
  });

  it.each(HOSTILE_CORPUS.map((entry) => [entry.name, entry.text] as const))(
    "parses and renders %s safely",
    (_name, text) => {
      expect(() => parseMarkdown(text)).not.toThrow();
      inspectRendered(text, assertSafeMarkdownDom);
    },
  );
});

describe("unsafe links", () => {
  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",
    "\u0000javascript:alert(1)",
    "java&#x09;script:alert(1)",
    "data:text/html,x",
    "vbscript:x",
    "file:///etc/passwd",
    "//evil.example/x",
    "/x",
    "../x",
  ])("renders [label](%s) without a link", (url) => {
    const container = renderMarkdown(`[label](${url})`);
    assertSafeMarkdownDom(container);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("label");
  });

  it("never renders an img for image syntax, and links it instead", () => {
    const container = renderMarkdown("![diagram](http://evil.example/x.png)");
    assertSafeMarkdownDom(container);
    expect(container.querySelector("img")).toBeNull();
    const anchor = container.querySelector("a");
    expect(anchor?.getAttribute("href")).toBe("http://evil.example/x.png");
    expect(anchor?.textContent).toBe("diagram (evil.example)");
  });

  it("labels an image without alt text as image", () => {
    const container = renderMarkdown("![](https://example.com/x.png)");
    expect(container.querySelector("a")?.textContent).toBe("image (example.com)");
  });

  it("leaves an image with an unsafe URL as its alt text", () => {
    const container = renderMarkdown("![alt](javascript:alert(1))");
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("alt");
  });
});

describe("link destination is always visible", () => {
  function anchorText(markdown: string): string | null | undefined {
    const container = renderMarkdown(markdown);
    assertSafeMarkdownDom(container);
    return container.querySelector("a")?.textContent;
  }

  it("appends the real host to a label that names another site", () => {
    expect(anchorText("[https://good.com](https://evil.com)")).toBe("https://good.com (evil.com)");
    expect(anchorText("[good.com](https://evil.com/x?y=1)")).toBe("good.com (evil.com)");
  });

  it("appends the host to an ordinary label too", () => {
    expect(anchorText("[docs](https://example.com/a)")).toBe("docs (example.com)");
  });

  it("includes the port and lowercases the host", () => {
    expect(anchorText("[x](https://EXAMPLE.com:8443/a)")).toBe("x (example.com:8443)");
  });

  it("shows punycode hosts as they are", () => {
    expect(anchorText("[x](https://xn--80ak6aa92e.com/)")).toBe("x (xn--80ak6aa92e.com)");
  });

  it("shows the address of a mailto link", () => {
    expect(anchorText("[write me](mailto:a@example.com)")).toBe("write me (a@example.com)");
  });

  it("adds nothing when the label already is the host", () => {
    expect(anchorText("[example.com](https://example.com/a)")).toBe("example.com");
    expect(anchorText("[https://example.com/](https://example.com/)")).toBe("https://example.com/");
    expect(anchorText("[**Example.com**](https://example.com)")).toBe("Example.com");
  });

  it("adds nothing when the label is the whole URL, which is also the fallback for an empty label", () => {
    expect(anchorText("[https://example.com/a?b=1](https://example.com/a?b=1)")).toBe(
      "https://example.com/a?b=1",
    );
    expect(anchorText("[](https://example.com/a)")).toBe("https://example.com/a");
  });

  it("does not take a label that only mentions the host as proof", () => {
    expect(anchorText("[https://good.com/evil.com](https://evil.com)")).toBe(
      "https://good.com/evil.com (evil.com)",
    );
    expect(anchorText("[notevil.com](https://evil.com)")).toBe("notevil.com (evil.com)");
  });

  it("flattens formatting inside the label before comparing", () => {
    expect(anchorText("[*good* `.com`](https://evil.com)")).toBe("good .com (evil.com)");
  });

  it("keeps the full href in the title", () => {
    const anchor = renderMarkdown("[a](https://evil.com/p?q=1)").querySelector("a");
    expect(anchor?.getAttribute("title")).toBe("https://evil.com/p?q=1");
  });

  it("links an image to its host as well", () => {
    expect(anchorText("![diagram](http://evil.example/x.png)")).toBe("diagram (evil.example)");
  });

  it.each([
    "https://аpple.com",
    "https://ｅｖｉｌ.com",
    "https://ㅤ.com",
    "https://good.com@evil.com",
    "https:///evil.com",
    "mailto:a@example.com?bcc=x@evil.com",
    "mailto:",
  ])("renders [label](%s) without a link", (url) => {
    const container = renderMarkdown(`[label](${url})`);
    assertSafeMarkdownDom(container);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("label");
  });
});

describe("markup is text", () => {
  it.each([
    "<b>x</b>",
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "&lt;script&gt;",
    "&amp; &#60;",
  ])("shows %s literally", (text) => {
    const container = renderMarkdown(text);
    assertSafeMarkdownDom(container);
    expect(container.textContent).toBe(text);
  });

  it("keeps HTML inside code as text", () => {
    const container = renderMarkdown("`<b>x</b>`\n\n```\n<script>1</script>\n```");
    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<b>x</b>");
    expect(container.textContent).toContain("<script>1</script>");
  });

  it("never autolinks a bare URL", () => {
    const container = renderMarkdown("see https://example.com and <https://example.com>");
    expect(container.querySelector("a")).toBeNull();
  });
});

describe("Markdown element", () => {
  it("renders nothing but the wrapper for empty text", () => {
    const container = renderMarkdown("");
    expect(container.textContent).toBe("");
    assertSafeMarkdownDom(container);
  });

  it("is a function component taking only text", () => {
    expect(Markdown.length).toBe(1);
  });
});
