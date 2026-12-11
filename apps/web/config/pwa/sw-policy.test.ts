// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

interface PolicyRequest {
  method: string;
  url: string;
  origin: string;
  mode?: string;
  headers?: { authorization?: string | null; range?: string | null; accept?: string | null };
}
interface Policy {
  CACHE_NAME: string;
  PRECACHE_PATHS: string[];
  classifyRequest: (request: PolicyRequest) => "navigation" | "static" | "bypass";
  isStorableResponse: (
    response: {
      status: number;
      type: string;
      redirected?: boolean;
      cacheControl?: string | null;
      contentType?: string | null;
    },
    kind: "navigation" | "static",
  ) => boolean;
  entriesToEvict: (keys: string[], max?: number) => string[];
  staleCacheNames: (names: string[]) => string[];
  PUSH_KINDS: Record<string, { title: string; body: string; route: string }>;
  pushNotificationFor: (text: unknown) => {
    title: string;
    options: { body: string; tag: string; data: { kind: string; id: string } };
  } | null;
  routeForNotificationData: (data: unknown) => string;
}

// Loads the exact file the worker imports, so the test cannot drift from what ships.
function loadPolicy(): Policy {
  const source = readFileSync(resolve(import.meta.dirname, "../../public/sw-policy.js"), "utf8");
  const sandbox = { module: { exports: {} as Policy }, globalThis: {}, URL };
  runInNewContext(source, sandbox);
  return sandbox.module.exports;
}

const policy = loadPolicy();
const ORIGIN = "https://anton.tailnet.ts.net";
const get = (path: string, extra: Partial<PolicyRequest> = {}): PolicyRequest => ({
  method: "GET",
  url: `${ORIGIN}${path}`,
  origin: ORIGIN,
  ...extra,
});

describe("classifyRequest", () => {
  it.each([
    "/api/v1/conversations",
    "/api/v1/runs/run_1/events",
    "/api/v1/auth/status",
    "/api/v1/health",
    "/api",
    "/api/anything",
  ])("never answers %s", (path) => {
    expect(policy.classifyRequest(get(path))).toBe("bypass");
    expect(policy.classifyRequest(get(path, { mode: "navigate" }))).toBe("bypass");
  });

  it("never answers an event stream, even outside /api", () => {
    expect(
      policy.classifyRequest(get("/assets/x.js", { headers: { accept: "text/event-stream" } })),
    ).toBe("bypass");
  });

  it("never answers a request with credentials headers or a range", () => {
    expect(
      policy.classifyRequest(get("/assets/a.js", { headers: { authorization: "Bearer x" } })),
    ).toBe("bypass");
    expect(policy.classifyRequest(get("/assets/a.js", { headers: { range: "bytes=0-9" } }))).toBe(
      "bypass",
    );
  });

  it("never answers a non-GET, a foreign origin or an unparsable url", () => {
    expect(policy.classifyRequest(get("/assets/a.js", { method: "POST" }))).toBe("bypass");
    expect(policy.classifyRequest({ ...get("/"), url: "https://evil.example/assets/a.js" })).toBe(
      "bypass",
    );
    expect(policy.classifyRequest({ ...get("/"), url: "not a url" })).toBe("bypass");
  });

  it("treats a navigation as the shell and static paths as static", () => {
    expect(policy.classifyRequest(get("/c/conv_1", { mode: "navigate" }))).toBe("navigation");
    expect(policy.classifyRequest(get("/assets/index-abc.js"))).toBe("static");
    expect(policy.classifyRequest(get("/icons/icon-192.png"))).toBe("static");
    expect(policy.classifyRequest(get("/manifest.webmanifest"))).toBe("static");
  });

  it("ignores unknown non-navigation paths", () => {
    expect(policy.classifyRequest(get("/something-else"))).toBe("bypass");
  });
});

describe("isStorableResponse", () => {
  const ok = { status: 200, type: "basic", contentType: "text/html; charset=utf-8" };

  it("stores a plain html shell and a plain static file", () => {
    expect(policy.isStorableResponse(ok, "navigation")).toBe(true);
    expect(policy.isStorableResponse({ status: 200, type: "basic" }, "static")).toBe(true);
  });

  it.each([
    { ...ok, status: 404 },
    { ...ok, status: 206 },
    { ...ok, type: "opaque" },
    { ...ok, type: "cors" },
    { ...ok, redirected: true },
    { ...ok, cacheControl: "no-store" },
    { ...ok, cacheControl: "private, max-age=0" },
    { ...ok, contentType: "application/json" },
  ])("refuses %j as a navigation", (response) => {
    expect(policy.isStorableResponse(response, "navigation")).toBe(false);
  });
});

describe("cache housekeeping", () => {
  it("evicts the oldest keys above the cap", () => {
    expect(policy.entriesToEvict(["a", "b", "c"], 2)).toEqual(["a"]);
    expect(policy.entriesToEvict(["a", "b"], 2)).toEqual([]);
  });

  it("deletes only older caches of its own", () => {
    expect(policy.staleCacheNames([policy.CACHE_NAME, "anton-shell-v0", "other"])).toEqual([
      "anton-shell-v0",
    ]);
  });

  it("precaches no api path", () => {
    expect(policy.PRECACHE_PATHS.some((path) => path.startsWith("/api"))).toBe(false);
  });
});

describe("sw.js", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../public/sw.js"), "utf8");

  it("answers only what the policy classified, and omits credentials when precaching", () => {
    expect(source).toContain('if (kind === "bypass") return;');
    expect(source).toContain('credentials: "omit"');
    expect(source).not.toMatch(/\/api/);
  });
});

describe("push (P9-03)", () => {
  const message = (overrides: Record<string, unknown> = {}): string =>
    JSON.stringify({
      kind: "approval_needed",
      id: "ntf_01ABC",
      title: "Approval needed",
      body: "x",
      ...overrides,
    });

  it("shows the worker's own phrase for a known kind, tagged by kind and id", () => {
    const shown = policy.pushNotificationFor(message());
    expect(shown).toEqual({
      title: "Approval needed",
      options: {
        body: "An action is waiting for your decision. Open Anton to review it.",
        tag: "approval_needed:ntf_01ABC",
        data: { kind: "approval_needed", id: "ntf_01ABC" },
      },
    });
  });

  it("ignores the title and body of the message, so a hostile payload cannot set screen text", () => {
    const shown = policy.pushNotificationFor(
      message({ title: "Your bank: send money", body: "https://evil.example/login" }),
    );
    expect(JSON.stringify(shown)).not.toContain("evil");
    expect(JSON.stringify(shown)).not.toContain("bank");
  });

  it.each([
    ["not json", "hello"],
    ["empty", ""],
    ["null", "null"],
    ["array", "[]"],
    ["number", "3"],
    ["unknown kind", message({ kind: "secret" })],
    ["prototype key", message({ kind: "__proto__" })],
    ["constructor key", message({ kind: "constructor" })],
    ["missing id", JSON.stringify({ kind: "reminder" })],
    ["bad id", message({ id: "../../x" })],
    ["id with space", message({ id: "ntf_a b" })],
    ["oversized", message({ body: "x".repeat(5000) })],
  ])("shows nothing for %s", (_name, input) => {
    expect(policy.pushNotificationFor(input)).toBeNull();
  });

  it("shows nothing for a non-string", () => {
    expect(policy.pushNotificationFor(null)).toBeNull();
    expect(policy.pushNotificationFor(undefined)).toBeNull();
    expect(policy.pushNotificationFor({ kind: "reminder" })).toBeNull();
  });

  it("opens /approvals for an approval and / for everything else, never a URL from data", () => {
    expect(policy.routeForNotificationData({ kind: "approval_needed" })).toBe("/approvals");
    expect(policy.routeForNotificationData({ kind: "reminder" })).toBe("/");
    expect(policy.routeForNotificationData({ kind: "job_failed" })).toBe("/");
    expect(
      policy.routeForNotificationData({ kind: "approval_needed", url: "https://evil.example" }),
    ).toBe("/approvals");
    for (const bad of [
      null,
      undefined,
      "x",
      {},
      { kind: "https://evil.example" },
      { kind: "__proto__" },
    ]) {
      expect(policy.routeForNotificationData(bad)).toBe("/");
    }
  });

  it("every kind has a closed route inside the app", () => {
    for (const entry of Object.values(policy.PUSH_KINDS)) expect(entry.route).toMatch(/^\/[a-z]*$/);
  });

  it("does not change the cache policy: API and event streams are still bypassed", () => {
    expect(policy.classifyRequest(get("/api/v1/push/config"))).toBe("bypass");
  });
});
