import { describe, expect, it } from "vitest";
import { MAX_URL_LENGTH } from "./limits.js";
import { toSafeHref } from "./safe-url.js";

describe("toSafeHref", () => {
  it.each([
    "http://example.com",
    "https://example.com/a?b=c#d",
    "HTTPS://EXAMPLE.COM/",
    "mailto:someone@example.com",
    "mailto:first.last+tag@sub.example.co.uk",
    "https://xn--80ak6aa92e.com/",
    "https://example.com/путь",
    "https://example.com:8443/a",
    "https://example.com/path(with)parens",
    "https://example.com/%0A%09",
  ])("accepts %s unchanged", (url) => {
    expect(toSafeHref(url)).toBe(url);
  });

  it("trims the surrounding whitespace of an otherwise safe URL", () => {
    expect(toSafeHref("  https://example.com  ")).toBe("https://example.com");
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["javascript", "javascript:alert(1)"],
    ["mixed case javascript", "JaVaScRiPt:alert(1)"],
    ["tab inside the scheme", "java\tscript:alert(1)"],
    ["newline inside the scheme", "java\nscript:alert(1)"],
    ["leading NUL", "\u0000javascript:alert(1)"],
    ["NUL inside the scheme", "java\u0000script:alert(1)"],
    ["entity encoded tab", "java&#x09;script:alert(1)"],
    ["entity encoded scheme", "&#106;avascript:alert(1)"],
    ["data", "data:text/html,<script>alert(1)</script>"],
    ["vbscript", "vbscript:msgbox(1)"],
    ["file", "file:///etc/passwd"],
    ["blob", "blob:https://example.com/uuid"],
    ["ftp", "ftp://example.com/x"],
    ["protocol relative", "//evil.example/x"],
    ["absolute path", "/x"],
    ["relative path", "../x"],
    ["bare host", "example.com"],
    ["http without slashes", "http:evil.example"],
    ["http with one slash", "http:/evil.example"],
    ["no host", "http://"],
    ["space in the URL", "https://exa mple.com"],
    ["space after the scheme", "https:// example.com"],
    ["trailing control char", "https://example.com/\u0007"],
    ["right-to-left override", "https://example.com/‮gpj.exe"],
    ["bidi isolate", "https://example.com/⁦x"],
    ["zero width space", "https://exa​mple.com"],
    ["byte order mark", "﻿https://example.com"],
    ["line separator", "https://example.com/ x"],
    ["no-break space", "https://example.com/ x"],
    ["Cyrillic lookalike host", "https://аpple.com"],
    ["fullwidth host", "https://ｅｖｉｌ.com"],
    ["Hangul filler host", "https://ㅤ.com"],
    ["Hangul choseong filler", "https://a\u115F.com"],
    ["Hangul jungseong filler", "https://a\u1160.com"],
    ["halfwidth Hangul filler", "https://a\uFFA0.com"],
    ["Braille blank", "https://a\u2800.com"],
    ["combining grapheme joiner", "https://a\u034F.com"],
    ["Khmer inherent vowel", "https://a\u17B4.com"],
    ["Mongolian free variation selector", "https://a\u180B.com"],
    ["invisible filler in the path", "https://example.com/\u3164"],
    ["userinfo that looks like a host", "https://good.com@evil.com"],
    ["userinfo with a password", "https://good.com:80@evil.com"],
    ["empty userinfo", "https://@evil.com"],
    ["empty authority", "https:///evil.com"],
    ["empty authority with more slashes", "https:////evil.com"],
    ["empty authority before a query", "https://?x=1"],
    ["backslash in the authority", "https://good.com\\@evil.com"],
    ["backslash after the scheme", "https://\\evil.com"],
    ["bare mailto", "mailto:"],
    ["mailto with a query", "mailto:a@example.com?bcc=x@evil.com"],
    ["mailto with a body", "mailto:a@example.com?body=hi"],
    ["mailto with only a query", "mailto:?bcc=x@evil.com"],
    ["mailto with a fragment", "mailto:a@example.com#x"],
    ["mailto with two addresses", "mailto:a@example.com,b@evil.com"],
    ["mailto without a domain dot", "mailto:a@localhost"],
    ["mailto without a local part", "mailto:@example.com"],
    ["mailto with percent encoding", "mailto:a%2Cb@example.com"],
    ["mailto with a non-ASCII domain", "mailto:a@exаmple.com"],
    ["mailto with a doubled dot domain", "mailto:a@example..com"],
  ])("rejects %s", (_name, url) => {
    expect(toSafeHref(url)).toBeNull();
  });

  it("accepts a URL of the maximum length and rejects one character more", () => {
    const prefix = "https://example.com/";
    const atLimit = prefix + "a".repeat(MAX_URL_LENGTH - prefix.length);
    expect(toSafeHref(atLimit)).toBe(atLimit);
    expect(toSafeHref(`${atLimit}a`)).toBeNull();
  });
});
