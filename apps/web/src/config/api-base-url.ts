import { ConfigError } from "./config-error.js";

const SETTING_NAME = "VITE_ANTON_API_BASE_URL";
const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);
const TRAILING_SLASHES = /\/+$/;
// The client adds this prefix to every request path itself.
const API_PREFIX_PATH = /^\/api\/v1(\/|$)/;

export interface ApiBaseUrlEnv {
  readonly VITE_ANTON_API_BASE_URL?: string | undefined;
}

function invalid(requirement: string): ConfigError {
  // The value is never echoed: it could carry credentials.
  return new ConfigError(`${SETTING_NAME} ${requirement}`);
}

function parseAbsoluteUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw invalid("must be empty or an absolute http(s) URL");
  }
}

// Outside a browser (a Node-side test) there is no page, so no origin can match.
function currentPageOrigin(): string | undefined {
  return typeof location === "undefined" ? undefined : location.origin;
}

/**
 * The backend base URL for the API client. Empty (the default) means same-origin relative URLs,
 * which is what the Vite proxy and the production server expect (ADR-0016). Anything else must be
 * an absolute http(s) URL on the page's own origin, without credentials, query or fragment: the
 * server sends no CORS headers, so a cross-origin backend could never answer.
 */
export function readApiBaseUrl(
  env: ApiBaseUrlEnv = import.meta.env,
  pageOrigin: string | undefined = currentPageOrigin(),
): string {
  const value = env.VITE_ANTON_API_BASE_URL?.trim() ?? "";
  if (value === "") return "";

  const url = parseAbsoluteUrl(value);
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw invalid("must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw invalid("must not contain credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw invalid("must not contain a query or fragment");
  }
  if (url.origin !== pageOrigin) {
    throw invalid("must have the same origin as the page (the backend sends no CORS headers)");
  }
  if (API_PREFIX_PATH.test(url.pathname)) {
    throw invalid("must not have a path starting with /api/v1: the client adds that prefix itself");
  }
  return url.origin + url.pathname.replace(TRAILING_SLASHES, "");
}
