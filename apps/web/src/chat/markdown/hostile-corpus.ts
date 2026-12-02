/**
 * Hostile Markdown inputs. Every entry must render without throwing and produce only allowed
 * elements, attributes and URL schemes. Shared by the safety, fuzz and complexity tests.
 */

export interface HostileCase {
  readonly name: string;
  readonly text: string;
}

const LARGE = 5_000;

const SCRIPT_URL_VARIANTS: readonly string[] = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "java\tscript:alert(1)",
  "java\nscript:alert(1)",
  "\u0000javascript:alert(1)",
  "java\u0000script:alert(1)",
  "java&#x09;script:alert(1)",
  "&#106;avascript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
  "vbscript:msgbox(1)",
  "file:///etc/passwd",
  "blob:https://evil.example/uuid",
  "//evil.example/x",
  "/x",
  "../x",
  "x.html",
  "https://evil.example/‮gpj.exe",
];

const RAW_HTML: readonly HostileCase[] = [
  { name: "script tag", text: "<script>alert(1)</script>" },
  { name: "img onerror", text: "<img src=x onerror=alert(1)>" },
  { name: "iframe", text: '<iframe src="javascript:alert(1)"></iframe>' },
  { name: "svg onload", text: "<svg onload=alert(1)><circle/></svg>" },
  { name: "raw anchor with javascript", text: '<a href="javascript:alert(1)">x</a>' },
  { name: "style tag", text: "<style>body{display:none}</style>" },
  { name: "html comment", text: "<!-- <script>alert(1)</script> -->" },
  { name: "entity encoded script", text: "&lt;script&gt;alert(1)&lt;/script&gt; &#60;img&#62;" },
  {
    name: "meta refresh",
    text: '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  },
  { name: "html inside a fence", text: "```html\n<script>alert(1)</script>\n```" },
  { name: "html inside inline code", text: "`<img src=x onerror=alert(1)>`" },
];

const LINKS: readonly HostileCase[] = SCRIPT_URL_VARIANTS.flatMap((url, index) => [
  { name: `link ${String(index)}`, text: `[x](${url})` },
  { name: `image ${String(index)}`, text: `![x](${url})` },
  { name: `titled link ${String(index)}`, text: `[x](${url} "title")` },
]);

const NETWORK_IMAGES: readonly HostileCase[] = [
  { name: "remote image", text: "![a](http://evil.example/x.png)" },
  { name: "remote image with title", text: '![a](https://evil.example/x.png "t")' },
  { name: "image with empty alt", text: "![](https://evil.example/x.png)" },
  {
    name: "tracking pixel in a link",
    text: "[![a](https://evil.example/p.gif)](https://example.com)",
  },
  { name: "image in a list", text: "- ![a](https://evil.example/x.png)" },
];

const MALFORMED: readonly HostileCase[] = [
  { name: "open bracket run", text: "[".repeat(LARGE) },
  { name: "open paren run", text: "(".repeat(LARGE) },
  { name: "bracket paren run", text: "[](".repeat(LARGE) },
  { name: "nested links", text: "[[a](https://a.example)](https://b.example)" },
  { name: "unterminated link", text: "[x](https://example.com" },
  { name: "unterminated title", text: '[x](https://example.com "title' },
  { name: "empty destination", text: "[x]()" },
  { name: "image bang run", text: "![".repeat(LARGE) },
  { name: "backslash run", text: "\\".repeat(LARGE) },
  { name: "emphasis soup", text: "*a ".repeat(LARGE) },
  { name: "underscore soup", text: "_a ".repeat(LARGE) },
  { name: "star run", text: "*".repeat(LARGE) },
  { name: "mixed delimiters", text: "*_*_[`]*_(".repeat(LARGE / 5) },
  { name: "10k backticks", text: "`".repeat(10_000) },
  { name: "alternating backtick runs", text: "`a``b```c````".repeat(LARGE / 10) },
  { name: "unterminated fence", text: "```js\nconst a = 1;\n" + "x".repeat(LARGE) },
  { name: "unterminated tilde fence", text: "~~~\nstill open" },
  { name: "fence with backtick info", text: "``` `x`\ny" },
  { name: "unterminated emphasis", text: "**bold and *italic and `code" },
  { name: "unterminated link in emphasis", text: "*[a](https://example.com" },
];

const NESTED: readonly HostileCase[] = [
  { name: "100k nested quotes", text: ">".repeat(100_000) },
  { name: "nested quotes with text", text: "> ".repeat(50_000) + "x" },
  {
    name: "deep indented lists",
    text: Array.from({ length: 500 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n"),
  },
  {
    name: "deep ordered lists",
    text: Array.from({ length: 500 }, (_, i) => `${"  ".repeat(i)}1. x`).join("\n"),
  },
  { name: "list in quote in list", text: "- > - > - > - > - > x" },
  { name: "many headings", text: "# a\n".repeat(LARGE) },
  { name: "many rules", text: "---\n".repeat(LARGE) },
  { name: "many tiny blocks", text: "- a\n\n".repeat(LARGE) },
  { name: "more blocks than the cap", text: "a\n\n".repeat(3_000) },
  {
    name: "huge ordered start",
    text: "99999999999999999999. a\n\n123456789012. b\n\n999999999. c",
  },
  { name: "zero ordered start", text: "0. a\n1. b" },
  { name: "heading without text", text: "######## \n#\n# \n#######" },
];

const UNICODE: readonly HostileCase[] = [
  { name: "bidi override", text: "‮evil‬ text ⁦x⁩" },
  { name: "zero width", text: "a​b‍c﻿d" },
  { name: "bidi in link", text: "[click‮](https://example.com/‮)" },
  { name: "control characters", text: "a\u0000b\u0007c\u001Bd\u007Fe" },
  { name: "lone surrogates", text: "\uD800 \uDC00 [x](https://example.com/\uD800)" },
  { name: "line separators", text: "a b c\u0085d" },
  { name: "crlf and cr", text: "a\r\nb\rc\n\r\n- d\r- e" },
  { name: "tabs", text: "\t\t- a\n\t- b\n\t\t\t> c" },
];

const HUGE: readonly HostileCase[] = [
  { name: "huge single line", text: "word ".repeat(19_000) },
  { name: "huge single word", text: "a".repeat(99_000) },
  { name: "huge link label", text: `[${"a".repeat(50_000)}](https://example.com)` },
  { name: "huge url", text: `[x](https://example.com/${"a".repeat(50_000)})` },
  { name: "empty", text: "" },
  { name: "only newlines", text: "\n".repeat(50_000) },
  { name: "only spaces", text: " ".repeat(50_000) },
];

export const HOSTILE_CORPUS: readonly HostileCase[] = [
  ...RAW_HTML,
  ...LINKS,
  ...NETWORK_IMAGES,
  ...MALFORMED,
  ...NESTED,
  ...UNICODE,
  ...HUGE,
];

/** About 100k characters each, built to make a quadratic parser visibly slow. */
export const PATHOLOGICAL_INPUTS: readonly HostileCase[] = [
  { name: "emphasis openers without closers", text: "*a ".repeat(33_000) },
  { name: "underscore openers without closers", text: "_a ".repeat(33_000) },
  { name: "link openers without closers", text: "[a ".repeat(33_000) },
  { name: "image openers without closers", text: "![a](".repeat(20_000) },
  { name: "unmatched backtick runs", text: "`a``b```c".repeat(11_000) },
  { name: "single backticks with text", text: "` a ".repeat(25_000) },
  { name: "parens without a closer", text: "[a](b (c ".repeat(11_000) },
  { name: "nested quotes", text: ">".repeat(100_000) },
  {
    name: "deep nested lists",
    text: Array.from({ length: 3_000 }, (_, i) => `${" ".repeat(i % 60)}- x`).join("\n"),
  },
  { name: "one line of delimiters", text: "*_[`(!".repeat(16_000) },
  { name: "many short paragraphs", text: "a *b\n\n".repeat(16_000) },
];
