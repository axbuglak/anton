import type { onRequestAsyncHookHandler } from "fastify";
import { isExactHttpOrigin } from "../config/exact-origin.js";
import { sendErrorResponse } from "./error-handling.js";

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"] as const;
const FORBIDDEN_MESSAGE = "Access is not allowed.";
const SAFE_FETCH_SITES: readonly string[] = ["same-origin", "none"];
const NAVIGATE_MODE = "navigate";
const READ_ONLY_METHODS: readonly string[] = ["GET", "HEAD"];

/** Host and Origin values the server accepts, against DNS rebinding and cross-site requests. */
export interface AccessPolicy {
  readonly allowedHosts: ReadonlySet<string>;
  readonly allowedOrigins: ReadonlySet<string>;
}

export interface AccessPolicyOptions {
  readonly port: number;
  readonly extraOrigins: readonly string[];
  /**
   * Also accepts the Host of each extra origin. Only for a server bound beyond loopback with
   * authentication required (ADR-0042): the origins are then the operator's explicit list.
   */
  readonly trustOriginHosts?: boolean;
}

/** An allow-list entry is malformed. Names no value: the entry could be anything the operator typed. */
export class AccessPolicyConfigError extends Error {
  constructor() {
    super("Each extra origin must be an exact http(s) origin: scheme://host[:port], no path.");
    this.name = "AccessPolicyConfigError";
  }
}

/**
 * Loopback names by default. The bind address is not an input: it is not trusted as a Host value.
 * A server beyond loopback (which needs `AUTH_MODE=required`) lists its public origins explicitly,
 * and only those hosts are added.
 */
export function createAccessPolicy(options: AccessPolicyOptions): AccessPolicy {
  if (!options.extraOrigins.every(isExactHttpOrigin)) {
    throw new AccessPolicyConfigError();
  }
  const allowedHosts = LOOPBACK_HOSTNAMES.map((hostname) => `${hostname}:${String(options.port)}`);
  const allowedOrigins = [...allowedHosts.map((host) => `http://${host}`), ...options.extraOrigins];
  const originHosts =
    options.trustOriginHosts === true
      ? options.extraOrigins.map((origin) => new URL(origin).host.toLowerCase())
      : [];
  return {
    allowedHosts: new Set([...allowedHosts, ...originHosts]),
    allowedOrigins: new Set(allowedOrigins),
  };
}

// A header that arrives twice is joined or an array: it equals no accepted value, so it is
// treated as "not proven safe" and falls to the stricter branch.
function isCrossSiteFetch(fetchSite: string | string[] | undefined): boolean {
  return fetchSite !== undefined && !SAFE_FETCH_SITES.includes(String(fetchSite));
}

function isNavigation(fetchMode: string | string[] | undefined): boolean {
  return (
    fetchMode !== undefined &&
    String(fetchMode)
      .split(",")
      .some((mode) => mode.trim() === NAVIGATE_MODE)
  );
}

/**
 * The `onRequest` hook that checks Host and Origin against the policy. It runs before routing,
 * so unknown routes and hijacked SSE routes are covered too. Header values are never echoed.
 *
 * Defense in depth with the browser's Fetch Metadata: a request that is not same-origin must
 * carry an allowed Origin (browsers always send one on cross-origin and state-changing requests),
 * which also stops other localhost ports and foreign sites. A top-level navigation that is not a
 * read cannot be this API's own client. A client that sends no Fetch Metadata (curl) is allowed.
 */
export function enforceAccessPolicy(policy: AccessPolicy): onRequestAsyncHookHandler {
  return async (request, reply) => {
    const { host, origin } = request.headers;
    // A missing Origin is a non-browser client (curl). A repeated header arrives joined or as an
    // array and matches no entry, so it is refused.
    const hostAllowed = typeof host === "string" && policy.allowedHosts.has(host.toLowerCase());
    const originAllowed =
      origin === undefined || (typeof origin === "string" && policy.allowedOrigins.has(origin));
    const crossSiteAllowed =
      !isCrossSiteFetch(request.headers["sec-fetch-site"]) ||
      (typeof origin === "string" && policy.allowedOrigins.has(origin));
    const navigationAllowed =
      !isNavigation(request.headers["sec-fetch-mode"]) ||
      READ_ONLY_METHODS.includes(request.method);
    if (hostAllowed && originAllowed && crossSiteAllowed && navigationAllowed) {
      return;
    }
    sendErrorResponse(reply, request, 403, "forbidden", FORBIDDEN_MESSAGE);
    return reply;
  };
}
