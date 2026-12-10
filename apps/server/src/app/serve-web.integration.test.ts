import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { useApiHarness } from "../api/api-test-harness.js";
import { WEB_UI_CSP, defaultWebRoot, isApiPath } from "./serve-web.js";

const INDEX = "<!doctype html><title>Anton</title><script type=module src=/assets/app.js></script>";
const SECRET = "SECRET-OUTSIDE-ASSETS";

const root = mkdtempSync(join(tmpdir(), "anton-web-"));
const outside = mkdtempSync(join(tmpdir(), "anton-outside-"));
mkdirSync(join(root, "assets"));
writeFileSync(join(root, "index.html"), INDEX);
writeFileSync(join(root, "assets", "app.js"), "console.log(1)");
writeFileSync(join(root, "assets", "app.css"), "body{}");
writeFileSync(join(root, "assets", "app.js.map"), "{}");
writeFileSync(join(root, "stats.json"), "{}");
writeFileSync(join(root, "tsconfig.tsbuildinfo"), "{}");
writeFileSync(join(outside, "secret.js"), SECRET);
symlinkSync(join(outside, "secret.js"), join(root, "assets", "link.js"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const start = useApiHarness();

describe("served web UI", () => {
  it("answers / and History API paths with index.html and the three security headers", async () => {
    const h = await start({ webRoot: root });
    for (const path of ["/", "/c/conv_01ABC", "/memory", "/approvals?x=1", "/c/a%2Fb"]) {
      const response = await h.request("GET", path);
      expect(response.status, path).toBe(200);
      expect(response.text).toBe(INDEX);
      expect(response.headers["content-type"]).toContain("text/html");
      expect(response.headers["content-security-policy"]).toBe(WEB_UI_CSP);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
    }
    expect(WEB_UI_CSP).toContain("frame-ancestors 'none'");
    expect(WEB_UI_CSP).toContain("form-action 'none'");
    expect(WEB_UI_CSP).toContain("base-uri 'none'");
    expect(WEB_UI_CSP).not.toContain("unsafe-inline");
  });

  it("serves assets with the headers and the right type", async () => {
    const h = await start({ webRoot: root });
    const js = await h.request("GET", "/assets/app.js");
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toContain("text/javascript");
    expect(js.headers["content-security-policy"]).toBe(WEB_UI_CSP);
    expect(js.headers["x-content-type-options"]).toBe("nosniff");
    expect((await h.request("GET", "/assets/app.css")).status).toBe(200);
  });

  it("serves nothing else from the web directory", async () => {
    const h = await start({ webRoot: root });
    for (const path of [
      "/stats.json",
      "/tsconfig.tsbuildinfo",
      "/assets/app.js.map",
      "/assets/missing.js",
      "/assets/",
      "/assets/link.js",
      "/assets/../stats.json",
      "/assets/%2e%2e/stats.json",
      "/assets/..%2fstats.json",
      "/assets/%2e%2e%2f%2e%2e%2fetc/passwd",
      "/assets/app.js%00.css",
      "/assets/..%5cstats.json",
      "/favicon.ico",
      "/foo/index.html",
    ]) {
      const response = await h.request("GET", path);
      expect(response.status, path).toBe(404);
      expect(response.text, path).not.toContain(SECRET);
      expect(response.text, path).not.toContain("<!doctype");
    }
  });

  it("answers an unknown /api path with the JSON 404, never HTML, and API routes as before", async () => {
    const h = await start({ webRoot: root });
    for (const path of ["/api/v1/nope", "/api", "/api/", "/api?x=1", "/api/v1/conversations/x/y"]) {
      const response = await h.request("GET", path);
      expect(response.status, path).toBe(404);
      expect(response.headers["content-type"]).toContain("application/json");
      expect((response.body as { error: { code: string } }).error.code).toBe("not_found");
    }
    const health = await h.request("GET", "/api/v1/health");
    expect(health.status).toBe(200);
    expect(health.headers["content-security-policy"]).toBeUndefined();
    expect(health.headers["cache-control"]).toBe("no-store");
    expect((await h.request("GET", "/api/v1/conversations")).headers["cache-control"]).toBe(
      "no-store",
    );
    expect((await h.request("GET", "/api/v1/nope")).headers["cache-control"]).toBe("no-store");
    expect((await h.request("GET", "/c/x")).headers["cache-control"]).toBe("no-cache");
    expect((await h.request("GET", "/api/v1/conversations")).status).toBe(200);
  });

  it("serves no UI without a webRoot", async () => {
    const h = await start({});
    const response = await h.request("GET", "/");
    expect(response.status).toBe(404);
    expect(response.headers["content-type"]).toContain("application/json");
  });

  it("does not weaken authentication: the UI is public, every API path stays protected", async () => {
    const h = await start({ webRoot: root, auth: {} });
    expect((await h.request("GET", "/c/conv_01ABC")).status).toBe(200);
    expect((await h.request("GET", "/assets/app.js")).status).toBe(200);
    for (const path of ["/api/v1/nope", "/api", "/api/", "/api/v1/conversations"]) {
      expect((await h.request("GET", path)).status, path).toBe(401);
    }
    // Only reads reach the UI route: a write to a UI path is not public.
    expect((await h.request("POST", "/c/x", { json: {} })).status).toBe(401);
  });
});

describe("helpers", () => {
  it("recognises the API namespace only", () => {
    expect(isApiPath("/api")).toBe(true);
    expect(isApiPath("/api/v1/x")).toBe(true);
    expect(isApiPath("/apiary")).toBe(false);
    expect(isApiPath("/c/api")).toBe(false);
  });

  it("finds no web root when the build is absent", () => {
    // apps/web/dist exists only after a web build; both outcomes are valid, never a throw.
    expect(["string", "undefined"]).toContain(typeof defaultWebRoot());
  });
});
