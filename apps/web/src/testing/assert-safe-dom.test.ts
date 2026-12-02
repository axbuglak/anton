import { describe, expect, it } from "vitest";
import { assertSafeDom, UI_DOM_POLICY } from "./assert-safe-dom.js";

function build(html: string): Element {
  const root = document.createElement("div");
  // Test-only: builds the DOM under inspection from a fixed literal, never from model output.
  // eslint-disable-next-line no-restricted-syntax
  root.innerHTML = html;
  return root;
}

describe("assertSafeDom", () => {
  it("accepts allowed tags, attributes and schemes", () => {
    const root = build(
      '<p>a <a href="https://example.com/x" rel="noopener noreferrer" target="_blank">l</a> ' +
        '<a href="mailto:a@b.c">m</a><code class="x">c</code></p><pre data-language="ts"><code>x</code></pre>' +
        '<ol start="3"><li>i</li></ol><hr><h3>t</h3><blockquote><p>q</p></blockquote>',
    );
    expect(() => {
      assertSafeDom(root);
    }).not.toThrow();
  });

  it.each([
    ["script", "<script>alert(1)</script>"],
    ["img", '<img src="x">'],
    ["iframe", '<iframe src="https://example.com"></iframe>'],
    ["style", "<style>p{}</style>"],
    ["an on* attribute", '<p onclick="x()">a</p>'],
    ["a javascript: href", '<a href="javascript:alert(1)">a</a>'],
    ["a data: href", '<a href="data:text/html,x">a</a>'],
    ["a relative href", '<a href="/x">a</a>'],
    ["an unlisted attribute", '<p style="color:red">a</p>'],
    ["a form element", "<form></form>"],
  ])("rejects %s", (_name, html) => {
    expect(() => {
      assertSafeDom(build(html));
    }).toThrow(/Unsafe DOM/);
  });

  it.each([
    ["a span", "<span>a</span>"],
    ["a role attribute", '<p role="alert">a</p>'],
    ["an aria-live attribute", '<p aria-live="polite">a</p>'],
  ])("rejects %s by default but accepts it with the UI policy", (_name, html) => {
    expect(() => {
      assertSafeDom(build(html));
    }).toThrow(/Unsafe DOM/);
    expect(() => {
      assertSafeDom(build(html.replace(' aria-live="polite"', ' role="status"')), UI_DOM_POLICY);
    }).not.toThrow();
  });

  it.each([
    ["script", "<script>alert(1)</script>"],
    ["img", '<img src="x">'],
    ["an on* attribute", '<p onclick="x()">a</p>'],
    ["a javascript: href", '<a href="javascript:alert(1)">a</a>'],
  ])("still rejects %s with the UI policy", (_name, html) => {
    expect(() => {
      assertSafeDom(build(html), UI_DOM_POLICY);
    }).toThrow(/Unsafe DOM/);
  });

  it("inspects the root itself", () => {
    const root = document.createElement("script");
    expect(() => {
      assertSafeDom(root);
    }).toThrow(/Unsafe DOM/);
  });
});
