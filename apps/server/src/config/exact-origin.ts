const HTTP_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/**
 * True for `scheme://host[:port]` with an http(s) scheme, no path, query or trailing slash, and
 * already in the form a browser sends. Comparing against the parsed origin rejects every
 * variant a browser would never send, so an allow-list entry can never silently not match.
 */
export function isExactHttpOrigin(value: string): boolean {
  if (!URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  // The URL parser keeps `*` in a host, but matching is exact, so a wildcard entry would look
  // like a pattern and silently match nothing.
  return HTTP_PROTOCOLS.has(url.protocol) && url.origin === value && !url.hostname.includes("*");
}
