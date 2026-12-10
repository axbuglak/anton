import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendErrorResponse } from "./error-handling.js";

/**
 * Serves the built web UI (ADR-0060). Reachable: `index.html` (also as the answer to every History
 * API path such as `/c/:id`), files under `assets/` and `icons/`, and the three PWA root files
 * `sw.js`, `sw-policy.js` and `manifest.webmanifest` (ADR-0071). Nothing else from
 * the web build is exposed, whatever else sits in the directory (source maps, type-check output).
 */

/** The one route pattern the UI uses. The auth hook treats it as public for non-API paths only. */
export const WEB_UI_ROUTE_PATTERN = "/*";

const API_PREFIX = "/api";
const ASSETS_PREFIX = "/assets/";
const ICONS_PREFIX = "/icons/";
const INDEX_FILE = "index.html";
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const REVALIDATE_CACHE = "no-cache";

// No inline script or style: the built page is one module script and one stylesheet. `data:` images
// cover small inlined icons. frame-ancestors guards the approval buttons against clickjacking.
export const WEB_UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": WEB_UI_CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

// PWA files at the root (ADR-0071): an exact-name allowlist. The service worker must be revalidated
// on every load so a new version applies; the manifest is small and may change with the build.
const ROOT_FILES: Readonly<Record<string, string>> = {
  "/sw.js": "sw.js",
  "/sw-policy.js": "sw-policy.js",
  "/manifest.webmanifest": "manifest.webmanifest",
};

// An allowlist by extension: a source map or an unknown type is never served from assets/.
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
};

/** True for `/api`, `/api/...` and `/api?...`: the API namespace, which HTML must never answer. */
export function isApiPath(url: string): boolean {
  return url === API_PREFIX || url.startsWith(`${API_PREFIX}/`) || url.startsWith(`${API_PREFIX}?`);
}

/** `apps/web/dist` next to this server build, when it exists. The layout is the same in src/ and dist/. */
export function defaultWebRoot(): string | undefined {
  const root = fileURLToPath(new URL("../../../web/dist", import.meta.url));
  return existsSync(join(root, INDEX_FILE)) ? root : undefined;
}

function applySecurityHeaders(reply: FastifyReply): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) void reply.header(name, value);
}

function pathnameOf(request: FastifyRequest): string {
  const queryAt = request.url.indexOf("?");
  return queryAt === -1 ? request.url : request.url.slice(0, queryAt);
}

function notFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendErrorResponse(reply, request, 404, "not_found", "Route not found");
}

/** Resolves a request path under `prefix` to a real file inside `assetsRoot`, or undefined. Symlinks cannot escape it. */
function resolveAsset(assetsRoot: string, pathname: string, prefix: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return undefined;
  }
  if (decoded === "" || decoded.includes("\0") || decoded.includes("\\")) return undefined;
  if (decoded.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  if (CONTENT_TYPES[extname(decoded).toLowerCase()] === undefined) return undefined;
  try {
    const real = realpathSync(resolve(assetsRoot, decoded));
    const inside = relative(assetsRoot, real);
    if (inside === "" || inside.startsWith("..") || inside.split(sep).includes("..")) {
      return undefined;
    }
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Registers the UI routes. Throws at start-up when `index.html` is missing, so a broken build
 * never starts as a server that answers every page with an error. Register this last.
 */
export function registerWebUi(app: FastifyInstance, webRoot: string): void {
  const indexHtml = readFileSync(join(webRoot, INDEX_FILE));
  const realDir = (name: string): string | undefined => {
    try {
      return realpathSync(join(webRoot, name));
    } catch {
      return undefined;
    }
  };
  const assetsRoot = realDir("assets");
  const iconsRoot = realDir("icons");
  const rootDir = realDir(".");

  app.get(WEB_UI_ROUTE_PATTERN, (request, reply) => {
    const pathname = pathnameOf(request);
    // Unknown API paths stay JSON, never HTML.
    if (isApiPath(pathname)) return notFound(request, reply);

    if (pathname.startsWith(ASSETS_PREFIX)) {
      const file =
        assetsRoot === undefined ? undefined : resolveAsset(assetsRoot, pathname, ASSETS_PREFIX);
      if (file === undefined) return notFound(request, reply);
      applySecurityHeaders(reply);
      return reply
        .header("cache-control", IMMUTABLE_CACHE)
        .type(CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream")
        .send(createReadStream(file));
    }

    if (pathname.startsWith(ICONS_PREFIX)) {
      const file =
        iconsRoot === undefined ? undefined : resolveAsset(iconsRoot, pathname, ICONS_PREFIX);
      if (file === undefined) return notFound(request, reply);
      applySecurityHeaders(reply);
      return reply
        .header("cache-control", REVALIDATE_CACHE)
        .type(CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream")
        .send(createReadStream(file));
    }

    const rootName = ROOT_FILES[pathname];
    if (rootName !== undefined) {
      const file = rootDir === undefined ? undefined : resolveAsset(rootDir, `/${rootName}`, "/");
      if (file === undefined) return notFound(request, reply);
      applySecurityHeaders(reply);
      return reply
        .header("cache-control", REVALIDATE_CACHE)
        .type(CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream")
        .send(createReadStream(file));
    }

    // A last segment with a dot is a file request (favicon, a map, index.html under a prefix), not
    // a UI route: ids and route names have none. Only the exact `/index.html` is the page.
    const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
    if (lastSegment.includes(".") && pathname !== `/${INDEX_FILE}`) {
      return notFound(request, reply);
    }
    applySecurityHeaders(reply);
    return reply
      .header("cache-control", REVALIDATE_CACHE)
      .type("text/html; charset=utf-8")
      .send(indexHtml);
  });
}
