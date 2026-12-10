/* global self, caches, fetch, importScripts, AntonSwPolicy */
// Static shell cache only (ADR-0070). The rules live in sw-policy.js. A request the policy
// classifies as "bypass" is never answered here, so API calls, event streams and anything with
// credentials headers go to the network exactly as without a worker.
importScripts("sw-policy.js");

const policy = AntonSwPolicy;

function toPolicyRequest(request) {
  return {
    method: request.method,
    url: request.url,
    origin: self.location.origin,
    mode: request.mode,
    headers: {
      authorization: request.headers.get("authorization"),
      range: request.headers.get("range"),
      accept: request.headers.get("accept"),
    },
  };
}

function storable(response, kind) {
  return policy.isStorableResponse(
    {
      status: response.status,
      type: response.type,
      redirected: response.redirected,
      cacheControl: response.headers.get("cache-control"),
      contentType: response.headers.get("content-type"),
    },
    kind,
  );
}

async function trim(cache) {
  const keys = await cache.keys();
  const doomed = policy.entriesToEvict(keys.map((key) => key.url));
  await Promise.all(doomed.map((url) => cache.delete(url)));
}

async function store(key, response, kind) {
  if (!storable(response, kind)) return;
  const cache = await caches.open(policy.CACHE_NAME);
  await cache.put(key, response.clone());
  await trim(cache);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      // A failing path (offline install, a server that refuses it) must not block the install.
      await Promise.all(
        policy.PRECACHE_PATHS.map(async (path) => {
          try {
            const response = await fetch(path, { credentials: "omit", cache: "reload" });
            await store(path, response, path === "/" ? "navigation" : "static");
          } catch {
            // Ignored on purpose: the shell is cached on first use instead.
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(policy.staleCacheNames(names).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

async function networkFirstShell(request) {
  try {
    const response = await fetch(request);
    await store(policy.SHELL_KEY, response, "navigation");
    return response;
  } catch (error) {
    const cached = await caches.match(policy.SHELL_KEY);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirstStatic(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  await store(request, response, "static");
  return response;
}

self.addEventListener("fetch", (event) => {
  const kind = policy.classifyRequest(toPolicyRequest(event.request));
  if (kind === "bypass") return;
  event.respondWith(
    kind === "navigation" ? networkFirstShell(event.request) : cacheFirstStatic(event.request),
  );
});
