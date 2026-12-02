import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createPinoLogger } from "../logging/create-logger.js";
import { buildApp } from "./build-app.js";
import type { ErrorBody } from "./error-handling.js";
import { TEST_ACCESS_POLICY } from "./access-policy.test-support.js";

const TEST_VERSION = "1.2.3";
const START_TIME_MS = 1_000_000;
const REQUEST_ID_PATTERN = /^req_[0-9A-HJKMNP-TV-Z]{26}$/;

interface TestApp {
  readonly app: FastifyInstance;
  readonly logLines: () => Record<string, unknown>[];
  advanceClock(milliseconds: number): void;
}

function createTestApp(): TestApp {
  const lines: string[] = [];
  let currentTimeMs = START_TIME_MS;
  const app = buildApp({
    loggerInstance: createPinoLogger(
      { level: "info" },
      {
        write(line) {
          lines.push(line);
        },
      },
    ),
    version: TEST_VERSION,
    now: () => currentTimeMs,
    access: TEST_ACCESS_POLICY,
  });
  return {
    app,
    logLines: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    advanceClock(milliseconds) {
      currentTimeMs += milliseconds;
    },
  };
}

describe("buildApp", () => {
  let current: TestApp;

  afterEach(async () => {
    await current.app.close();
  });

  describe("GET /api/v1/health", () => {
    it("returns status, version and uptime, and nothing else", async () => {
      current = createTestApp();
      current.advanceClock(5_900);

      const response = await current.app.inject({ method: "GET", url: "/api/v1/health" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "ok", version: TEST_VERSION, uptimeSeconds: 5 });
    });

    it("never reports a negative uptime when the wall clock steps backwards", async () => {
      current = createTestApp();
      current.advanceClock(-60_000);

      const response = await current.app.inject({ method: "GET", url: "/api/v1/health" });

      expect(response.json()).toMatchObject({ uptimeSeconds: 0 });
    });
  });

  describe("request IDs", () => {
    it("mints an ID and returns it in the x-request-id header", async () => {
      current = createTestApp();

      const response = await current.app.inject({ method: "GET", url: "/api/v1/health" });

      expect(response.headers["x-request-id"]).toMatch(REQUEST_ID_PATTERN);
    });

    it("reuses a safe ID supplied by the caller", async () => {
      current = createTestApp();

      const response = await current.app.inject({
        method: "GET",
        url: "/api/v1/health",
        headers: { "x-request-id": "trace-abc_123" },
      });

      expect(response.headers["x-request-id"]).toBe("trace-abc_123");
    });

    it.each(["has spaces", "semi;colon", "a".repeat(65), "new\\nline"])(
      "replaces an unsafe supplied ID (%s)",
      async (unsafeId) => {
        current = createTestApp();

        const response = await current.app.inject({
          method: "GET",
          url: "/api/v1/health",
          headers: { "x-request-id": unsafeId },
        });

        expect(response.headers["x-request-id"]).toMatch(REQUEST_ID_PATTERN);
      },
    );

    it("puts the request ID on every log line for that request", async () => {
      current = createTestApp();

      const response = await current.app.inject({ method: "GET", url: "/api/v1/health" });

      const requestId = response.headers["x-request-id"];
      const requestLines = current.logLines().filter((line) => line["requestId"] === requestId);
      expect(requestLines.length).toBeGreaterThan(0);
      expect(current.logLines().every((line) => line["requestId"] === requestId)).toBe(true);
    });
  });

  describe("request logging", () => {
    it("logs method and path only, never the query, headers or host", async () => {
      current = createTestApp();

      await current.app.inject({
        method: "GET",
        url: "/api/v1/health?cursor=SECRETCURSOR&x=SECRETQ",
        headers: {
          host: "localhost:80",
          origin: "http://SECRETORIGIN.test",
          "x-marker": "SECRETH",
        },
      });

      const text = JSON.stringify(current.logLines());
      for (const secret of ["SECRETCURSOR", "SECRETQ", "SECRETORIGIN", "SECRETH", "localhost"]) {
        expect(text).not.toContain(secret);
      }
      const incoming = current.logLines().find((line) => line["msg"] === "incoming request");
      expect(incoming?.["req"]).toEqual({ method: "GET", path: "/api/v1/health" });
      expect(incoming?.["requestId"]).toMatch(REQUEST_ID_PATTERN);
    });
  });

  describe("errors", () => {
    it("answers an unknown route with a 404 in the error shape", async () => {
      current = createTestApp();

      const response = await current.app.inject({ method: "GET", url: "/api/v1/nope" });

      const body = response.json<ErrorBody>();
      expect(response.statusCode).toBe(404);
      expect(body.error.code).toBe("not_found");
      expect(body.error.requestId).toBe(response.headers["x-request-id"]);
    });

    it("keeps the status of a client error, such as malformed JSON", async () => {
      current = createTestApp();
      current.app.post("/echo", (request) => request.body);

      const response = await current.app.inject({
        method: "POST",
        url: "/echo",
        headers: { "content-type": "application/json" },
        payload: "{not json",
      });

      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorBody>().error.code).toBe("bad_request");
    });

    it("hides the details of an unexpected error and logs them instead", async () => {
      current = createTestApp();
      current.app.get("/boom", () => {
        throw new Error("secret table name: users_private");
      });

      const response = await current.app.inject({ method: "GET", url: "/boom" });

      const body = response.json<ErrorBody>();
      expect(response.statusCode).toBe(500);
      expect(body.error).toMatchObject({
        code: "internal_error",
        message: "Internal server error",
      });
      expect(response.body).not.toContain("users_private");
      expect(JSON.stringify(current.logLines())).toContain("users_private");
    });
  });
});
