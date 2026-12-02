import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createPinoLogger } from "../logging/create-logger.js";
import { AccessPolicyConfigError, createAccessPolicy, type AccessPolicy } from "./access-policy.js";
import { TEST_ACCESS_POLICY } from "./access-policy.test-support.js";
import { buildApp } from "./build-app.js";
import type { ErrorBody } from "./error-handling.js";

const PORT = 3000;
const HOSTILE = "SECRET-marker-do-not-leak";
const POLICY = createAccessPolicy({
  port: PORT,
  extraOrigins: ["http://localhost:5173"],
});

describe("createAccessPolicy", () => {
  it("allows the three loopback names on the configured port", () => {
    expect([...POLICY.allowedHosts].sort()).toEqual(
      ["127.0.0.1:3000", "[::1]:3000", "localhost:3000"].sort(),
    );
  });

  it("allows the loopback origins and the extra origins", () => {
    expect(POLICY.allowedOrigins).toEqual(
      new Set([
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://[::1]:3000",
        "http://localhost:5173",
      ]),
    );
  });

  it("lists an origin once even when it is configured twice or equals a loopback origin", () => {
    const policy = createAccessPolicy({
      port: PORT,
      extraOrigins: ["http://localhost:5173", "http://localhost:5173", "http://localhost:3000"],
    });

    expect([...policy.allowedOrigins].sort()).toEqual(
      [
        "http://127.0.0.1:3000",
        "http://[::1]:3000",
        "http://localhost:3000",
        "http://localhost:5173",
      ].sort(),
    );
  });

  it.each(["http://*.example.test", "https://*"])("rejects the wildcard origin %s", (origin) => {
    expect(() => createAccessPolicy({ port: PORT, extraOrigins: [origin] })).toThrow(
      AccessPolicyConfigError,
    );
  });

  it("does not trust the bind host on its own", () => {
    const policy = createAccessPolicy({ port: PORT, extraOrigins: [] });

    expect(policy.allowedHosts.has("0.0.0.0:3000")).toBe(false);
  });

  it.each([
    "http://localhost:5173/",
    "http://localhost:5173/app",
    "localhost:5173",
    "ftp://localhost",
    "*",
    "",
    `https://${HOSTILE}.example/x`,
  ])("rejects the extra origin %j with a fixed error that names no value", (origin) => {
    const create = (): AccessPolicy => createAccessPolicy({ port: PORT, extraOrigins: [origin] });

    expect(create).toThrow(AccessPolicyConfigError);
    expect(create).toThrow(expect.not.stringContaining(HOSTILE));
  });
});

describe("enforceAccessPolicy", () => {
  let app: FastifyInstance;

  function start(policy: AccessPolicy = POLICY): void {
    app = buildApp({
      loggerInstance: createPinoLogger({ level: "silent" }),
      version: "0.0.0",
      now: () => 0,
      access: policy,
    });
    app.get("/ping", () => ({ ok: true }));
  }

  afterEach(async () => {
    await app.close();
  });

  const request = (headers: Record<string, string | string[]>, url = "/ping") =>
    app.inject({ method: "GET", url, headers });

  it.each(["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "LOCALHOST:3000"])(
    "allows Host %s",
    async (host) => {
      start();

      const response = await request({ host });

      expect(response.statusCode).toBe(200);
    },
  );

  it.each([
    "evil.example:3000",
    "evil.example",
    "localhost",
    "localhost:3001",
    "localhost:3000.evil.example",
    "127.0.0.1",
    "192.168.1.20:3000",
  ])("refuses Host %s (DNS rebinding)", async (host) => {
    start();

    const response = await request({ host });

    expect(response.statusCode).toBe(403);
    expect(response.json<ErrorBody>()).toEqual({
      error: {
        code: "forbidden",
        message: "Access is not allowed.",
        requestId: response.headers["x-request-id"],
      },
    });
    expect(response.body).not.toContain("evil.example");
  });

  it("refuses an empty Host", async () => {
    start();

    expect((await request({ host: "" })).statusCode).toBe(403);
  });

  it("refuses a request without a Host header", async () => {
    start();

    const response = await app.inject({ method: "GET", url: "/ping", headers: { host: "" } });

    expect(response.statusCode).toBe(403);
  });

  it("allows a request without an Origin header", async () => {
    start();

    expect((await request({ host: "localhost:3000" })).statusCode).toBe(200);
  });

  it.each(["http://localhost:3000", "http://localhost:5173", "http://[::1]:3000"])(
    "allows Origin %s",
    async (origin) => {
      start();

      expect((await request({ host: "localhost:3000", origin })).statusCode).toBe(200);
    },
  );

  it.each([
    "http://evil.example",
    "https://localhost:3000",
    "http://localhost:5174",
    "null",
    "",
    `http://${HOSTILE}.example`,
  ])("refuses Origin %j", async (origin) => {
    start();

    const response = await request({ host: "localhost:3000", origin });

    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain(HOSTILE);
    expect(response.body).not.toContain("evil.example");
  });

  it("cannot be configured to allow the literal null origin", () => {
    expect(() => createAccessPolicy({ port: PORT, extraOrigins: ["null"] })).toThrow(
      AccessPolicyConfigError,
    );
  });

  it("refuses a duplicated Origin header", async () => {
    start();

    const response = await request({
      host: "localhost:3000",
      origin: ["http://localhost:3000", "http://localhost:3000"],
    });

    expect(response.statusCode).toBe(403);
  });

  describe("Fetch Metadata", () => {
    const HOST = "localhost:3000";
    const ALLOWED_ORIGIN = "http://localhost:5173";

    it.each(["cross-site", "same-site"])(
      "refuses Sec-Fetch-Site %s without an Origin",
      async (site) => {
        start();

        const response = await request({ host: HOST, "sec-fetch-site": site });

        expect(response.statusCode).toBe(403);
      },
    );

    it.each(["cross-site", "same-site"])(
      "allows Sec-Fetch-Site %s with an allowed Origin",
      async (site) => {
        start();

        const response = await request({
          host: HOST,
          "sec-fetch-site": site,
          origin: ALLOWED_ORIGIN,
        });

        expect(response.statusCode).toBe(200);
      },
    );

    it("refuses Sec-Fetch-Site cross-site with a foreign Origin", async () => {
      start();

      const response = await request({
        host: HOST,
        "sec-fetch-site": "cross-site",
        origin: "http://evil.example",
      });

      expect(response.statusCode).toBe(403);
    });

    it.each(["same-origin", "none"])("allows Sec-Fetch-Site %s without an Origin", async (site) => {
      start();

      expect((await request({ host: HOST, "sec-fetch-site": site })).statusCode).toBe(200);
    });

    it("refuses a repeated Sec-Fetch-Site header without an Origin", async () => {
      start();

      const response = await request({
        host: HOST,
        "sec-fetch-site": ["same-origin", "same-origin"],
      });

      expect(response.statusCode).toBe(403);
    });

    it("refuses Sec-Fetch-Site same-origin that arrives with an unknown value", async () => {
      start();

      expect((await request({ host: HOST, "sec-fetch-site": "weird" })).statusCode).toBe(403);
    });

    it("refuses a navigation that is not a read", async () => {
      start();

      const response = await app.inject({
        method: "POST",
        url: "/ping",
        headers: { host: HOST, "sec-fetch-mode": "navigate" },
      });

      expect(response.statusCode).toBe(403);
    });

    it("allows a navigation that is a GET", async () => {
      start();

      const response = await request({ host: HOST, "sec-fetch-mode": "navigate" });

      expect(response.statusCode).toBe(200);
    });

    it("refuses a repeated Sec-Fetch-Mode header that contains navigate on a write", async () => {
      start();

      const response = await app.inject({
        method: "DELETE",
        url: "/ping",
        headers: { host: HOST, "sec-fetch-mode": ["cors", "navigate"] },
      });

      expect(response.statusCode).toBe(403);
    });

    it("allows a request with no Fetch Metadata, like curl", async () => {
      start();

      expect((await request({ host: HOST })).statusCode).toBe(200);
    });

    it("answers with the standard error shape and echoes nothing", async () => {
      start();

      const response = await request({ host: HOST, "sec-fetch-site": "cross-site" });

      expect(response.json<ErrorBody>().error.code).toBe("forbidden");
      expect(response.body).not.toContain("cross-site");
    });
  });

  it("checks before routing, so an unknown route is refused too", async () => {
    start();

    const response = await request({ host: "evil.example" }, "/does-not-exist");

    expect(response.statusCode).toBe(403);
  });

  it("lets the default test policy answer inject's own Host", async () => {
    start(TEST_ACCESS_POLICY);

    const response = await app.inject({ method: "GET", url: "/ping" });

    expect(response.statusCode).toBe(200);
  });
});
