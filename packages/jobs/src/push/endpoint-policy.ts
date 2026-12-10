// The server POSTs to a push endpoint that a client chose, so the URL is validated before it is
// stored AND again before every send (SSRF defence, ADR-0055). The default is an allowlist of the
// browser vendors' push services; an IP literal or local name is refused whatever the allowlist.

export const MAX_PUSH_ENDPOINT_CHARS = 1024;

/** Chrome and Chromium (FCM), Firefox, Edge (Windows Notification Service), Safari and iOS. */
export const DEFAULT_PUSH_ENDPOINT_ALLOWLIST: readonly string[] = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "*.notify.windows.com",
  "web.push.apple.com",
];

export type EndpointProblem =
  | "too_long"
  | "invalid_url"
  | "not_https"
  | "credentials"
  | "port"
  | "ip_literal"
  | "local_name"
  | "invalid_host"
  | "not_allowed_host";

export type EndpointCheck =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly problem: EndpointProblem };

const HOST_ENTRY_PATTERN =
  /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".corp"];

/** An allowlist entry is `host.example` (exact) or `*.example.com` (any subdomain, not the apex). */
export function isValidAllowlistEntry(entry: string): boolean {
  if (entry.length > 253 || !HOST_ENTRY_PATTERN.test(entry)) return false;
  // A numeric last label would make it an address, not a name.
  const labels = entry.split(".");
  return !/^\d+$/.test(labels.at(-1) ?? "") && !labels.some((label) => label.startsWith("xn--"));
}

function hostAllowed(host: string, allowlist: readonly string[]): boolean {
  return allowlist.some((entry) =>
    entry.startsWith("*.") ? host.endsWith(entry.slice(1)) : host === entry,
  );
}

export function checkPushEndpoint(
  endpoint: string,
  allowlist: readonly string[] = DEFAULT_PUSH_ENDPOINT_ALLOWLIST,
): EndpointCheck {
  if (endpoint.length > MAX_PUSH_ENDPOINT_CHARS) return { ok: false, problem: "too_long" };
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, problem: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, problem: "not_https" };
  if (url.username !== "" || url.password !== "") return { ok: false, problem: "credentials" };
  if (url.port !== "") return { ok: false, problem: "port" };
  const host = url.hostname;
  // `new URL` already turned 0x7f.1, 2130706433 and [::1] into canonical IPv4 and bracketed IPv6.
  if (host.startsWith("[") || /^\d+(\.\d+){0,3}$/.test(host)) {
    return { ok: false, problem: "ip_literal" };
  }
  if (host === "localhost" || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, problem: "local_name" };
  }
  const labels = host.split(".");
  if (
    labels.length < 2 ||
    labels.some((label) => !LABEL_PATTERN.test(label) || label.startsWith("xn--")) ||
    /^\d+$/.test(labels.at(-1) ?? "")
  ) {
    // Covers a trailing dot, an IDN (punycode) name and anything outside plain ASCII.
    return { ok: false, problem: "invalid_host" };
  }
  if (!hostAllowed(host, allowlist)) return { ok: false, problem: "not_allowed_host" };
  return { ok: true, url };
}
