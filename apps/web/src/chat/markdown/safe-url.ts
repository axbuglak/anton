import { MAX_URL_LENGTH } from "./limits.js";

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

// Any control, format (bidi, zero-width, BOM) or separator character: URL parsers silently drop
// some of them (tab, newline), which is how "java\tscript:" reaches a browser as "javascript:".
// Default_Ignorable_Code_Point adds the invisible letters and marks that render as nothing
// (Hangul fillers U+115F U+1160 U+3164 U+FFA0, U+034F, Khmer vowels, variation selectors).
// U+2800 (Braille blank) is not default-ignorable but is just as invisible.
const FORBIDDEN_URL_CHARACTER =
  /[\p{Cc}\p{Cf}\p{Z}\s\p{Default_Ignorable_Code_Point}⠀\u{2060}-\u{206F}]/u;

// "http:host" parses as an absolute URL here but a browser resolves it against the page, so the
// allowed forms are spelled out instead of trusting the parser alone.
const HTTP_FORM = /^https?:\/\/([^/?#]*)/i;
const MAILTO_PREFIX = /^mailto:/i;

// A single plain address. No "?" (bcc, body, subject), no list, no percent escapes, ASCII only.
const PLAIN_MAILTO =
  /^mailto:([A-Za-z0-9._+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)$/i;

const NON_ASCII = /[^\p{ASCII}]/u;

/**
 * Returns the trimmed input when it is an absolute http, https or plain mailto URL within limits,
 * else null. The input is returned unchanged rather than `URL.href`, so the text the reader sees
 * (the link title) is exactly the string that is linked, with no normalization in between.
 *
 * Hosts must be ASCII (punycode `xn--` is ASCII and is shown as is), so a lookalike or fullwidth
 * host cannot pass for another site, and userinfo is refused so "good.com@evil.com" cannot either.
 */
export function toSafeHref(raw: string): string | null {
  const value = trimSpaces(raw);
  if (value.length === 0 || value.length > MAX_URL_LENGTH) return null;
  if (FORBIDDEN_URL_CHARACTER.test(value)) return null;
  if (MAILTO_PREFIX.test(value)) return PLAIN_MAILTO.test(value) ? value : null;
  return isPlainHttpUrl(value) ? value : null;
}

/**
 * The destination a reader should see next to a link label: host (with port) for http(s), the
 * address for mailto. Null when `href` is not one `toSafeHref` accepts.
 */
export function destinationOf(href: string): string | null {
  if (toSafeHref(href) !== href) return null;
  const mailto = PLAIN_MAILTO.exec(href);
  if (mailto !== null) return mailto[1] ?? null;
  return parseUrl(href)?.host ?? null;
}

/** Only plain spaces are trimmed: String.trim() would also swallow a leading byte order mark. */
function trimSpaces(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charAt(start) === " ") start++;
  while (end > start && raw.charAt(end - 1) === " ") end--;
  return raw.slice(start, end);
}

function isPlainHttpUrl(value: string): boolean {
  const authority = HTTP_FORM.exec(value)?.[1];
  if (authority === undefined || authority === "") return false;
  // The raw authority is checked as well as the parsed one: the parser normalizes away the very
  // tricks (fullwidth letters, backslashes, userinfo) that make a link look like another site.
  if (NON_ASCII.test(authority) || authority.includes("\\") || authority.includes("@"))
    return false;
  const url = parseUrl(value);
  if (url === null || !ALLOWED_PROTOCOLS.has(url.protocol)) return false;
  return url.hostname !== "" && url.username === "" && url.password === "";
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    // Not parseable as an absolute URL: not a link.
    return null;
  }
}
