/* global self, module */
// The cache rules of the service worker, kept free of any service worker API so a unit test can
// load this exact file. The worker only ever stores the static shell: never /api, never an event
// stream, never a request that carries credentials headers. Everything else goes straight to the
// network without the worker answering (no respondWith), so authenticated data is never cached
// or served from here.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module !== null && module.exports) module.exports = api;
  else root.AntonSwPolicy = api;
})(globalThis, function () {
  const CACHE_PREFIX = "anton-shell-";
  const CACHE_NAME = CACHE_PREFIX + "v1";
  const SHELL_KEY = "/";
  const PRECACHE_PATHS = [
    "/",
    "/manifest.webmanifest",
    "/icons/icon-192.png",
    "/icons/icon-512.png",
    "/icons/apple-touch-icon.png",
  ];
  const STATIC_PREFIXES = ["/assets/", "/icons/"];
  const STATIC_EXACT = ["/manifest.webmanifest", "/favicon.ico"];
  const MAX_ENTRIES = 80;

  /**
   * @param {{method: string, url: string, origin: string, mode?: string,
   *   headers?: {authorization?: string|null, range?: string|null, accept?: string|null}}} request
   * @returns {"navigation" | "static" | "bypass"}
   */
  function classifyRequest(request) {
    if (request.method !== "GET") return "bypass";
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return "bypass";
    }
    if (url.origin !== request.origin) return "bypass";
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return "bypass";
    const headers = request.headers ?? {};
    if (headers.authorization) return "bypass";
    if (headers.range) return "bypass";
    if ((headers.accept ?? "").includes("text/event-stream")) return "bypass";
    if (request.mode === "navigate") return "navigation";
    if (STATIC_EXACT.includes(url.pathname)) return "static";
    if (STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) return "static";
    return "bypass";
  }

  /**
   * A response may be stored only when it is a plain same-origin 200 that the server did not
   * mark private or no-store. A redirect (for example to a login page) is never stored.
   * @param {{status: number, type: string, redirected?: boolean, cacheControl?: string|null,
   *   contentType?: string|null}} response
   * @param {"navigation" | "static"} kind
   */
  function isStorableResponse(response, kind) {
    if (response.status !== 200 || response.type !== "basic") return false;
    if (response.redirected === true) return false;
    if (/\b(no-store|private)\b/i.test(response.cacheControl ?? "")) return false;
    if (kind === "navigation") return /^text\/html\b/i.test(response.contentType ?? "");
    return true;
  }

  /** Cache keys to delete so at most `max` stay, oldest first (insertion order). */
  function entriesToEvict(keys, max = MAX_ENTRIES) {
    return keys.length <= max ? [] : keys.slice(0, keys.length - max);
  }

  /** Names of caches this worker owns but no longer uses. */
  function staleCacheNames(names) {
    return names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME);
  }

  // Push (P9-03, ADR-0055). The server sends a closed kind and an opaque id plus fixed phrases.
  // The worker shows its OWN fixed phrase for the kind and ignores the title and body in the
  // message, so nothing a payload carries can become text on the screen. Keep the phrases equal to
  // the server's (a test in packages/jobs compares them).
  const PUSH_KINDS = {
    reminder: { title: "Reminder", body: "A reminder fired. Open Anton to see it.", route: "/" },
    approval_needed: {
      title: "Approval needed",
      body: "An action is waiting for your decision. Open Anton to review it.",
      route: "/approvals",
    },
    job_failed: {
      title: "A background job failed",
      body: "Open Anton for details.",
      route: "/",
    },
    integration_error: {
      title: "An integration has a problem",
      body: "Open Anton for details.",
      route: "/",
    },
  };
  const PUSH_ID_PATTERN = /^ntf_[A-Za-z0-9]{1,64}$/;
  const MAX_PUSH_TEXT_CHARS = 2048;

  /**
   * The notification to show for a push message, or null to show nothing (malformed, unknown kind,
   * a bad id, oversized). Never reads title or body from the message.
   * @param {string | null | undefined} text
   * @returns {{title: string, options: {body: string, tag: string, data: {kind: string, id: string}}} | null}
   */
  function pushNotificationFor(text) {
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_PUSH_TEXT_CHARS) {
      return null;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) return null;
    const kind = message.kind;
    const id = message.id;
    if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(PUSH_KINDS, kind)) {
      return null;
    }
    if (typeof id !== "string" || !PUSH_ID_PATTERN.test(id)) return null;
    const phrase = PUSH_KINDS[kind];
    // One tag per kind and id: a repeat of the same notification replaces the earlier one.
    return {
      title: phrase.title,
      options: { body: phrase.body, tag: kind + ":" + id, data: { kind, id } },
    };
  }

  /**
   * The in-app path a tap opens, from the closed kind only. Never a URL from the message.
   * @param {unknown} data the notification's data
   * @returns {string}
   */
  function routeForNotificationData(data) {
    const kind = typeof data === "object" && data !== null ? data.kind : undefined;
    if (typeof kind === "string" && Object.prototype.hasOwnProperty.call(PUSH_KINDS, kind)) {
      return PUSH_KINDS[kind].route;
    }
    return "/";
  }

  return {
    PUSH_KINDS,
    pushNotificationFor,
    routeForNotificationData,
    CACHE_NAME,
    CACHE_PREFIX,
    SHELL_KEY,
    PRECACHE_PATHS,
    MAX_ENTRIES,
    classifyRequest,
    isStorableResponse,
    entriesToEvict,
    staleCacheNames,
  };
});
