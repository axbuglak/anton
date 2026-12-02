import { RepositoryError } from "@anton/domain";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { REPOSITORY_ERROR_MAPPING, SEND_MESSAGE_ERROR_MAPPING } from "../api/error-mapping.js";
import { RequestValidationError } from "../api/validation.js";
import { SendMessageError, type SendMessageErrorCode } from "../application/index.js";
import { createPinoLogger } from "../logging/create-logger.js";
import { buildApp } from "./build-app.js";
import {
  sendErrorResponse,
  type DirectErrorCode,
  type DirectErrorStatus,
  type ErrorBody,
} from "./error-handling.js";
import { TEST_ACCESS_POLICY } from "./access-policy.test-support.js";

const CASES: readonly (readonly [DirectErrorStatus, DirectErrorCode])[] = [
  [400, "bad_request"],
  [403, "forbidden"],
  [404, "run_not_found"],
  [410, "replay_gap"],
  [503, "sse_capacity"],
];

describe("sendErrorResponse", () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  it.each(CASES)("answers %s with code %s in the standard error shape", async (status, code) => {
    app = buildApp({
      loggerInstance: createPinoLogger({ level: "silent" }),
      version: "0.0.0",
      now: () => 0,
      access: TEST_ACCESS_POLICY,
    });
    app.get("/direct", (request, reply) =>
      sendErrorResponse(reply, request, status, code, "Fixed text"),
    );

    const response = await app.inject({ method: "GET", url: "/direct" });

    expect(response.statusCode).toBe(status);
    expect(response.json<ErrorBody>()).toEqual({
      error: { code, message: "Fixed text", requestId: response.headers["x-request-id"] },
    });
    expect(response.headers["x-request-id"]).toMatch(/^req_/);
  });
});

const SECRET = "SECRET-marker-do-not-leak";
const LARGE_BODY_BYTES = 300_000;

describe("error handler", () => {
  let app: FastifyInstance;
  let logLines: string[];

  function start(): void {
    logLines = [];
    app = buildApp({
      loggerInstance: createPinoLogger(
        { level: "debug" },
        {
          write(line) {
            logLines.push(line);
          },
        },
      ),
      version: "0.0.0",
      now: () => 0,
      access: TEST_ACCESS_POLICY,
    });
  }

  afterEach(async () => {
    await app.close();
  });

  describe("Fastify client errors", () => {
    const JSON_HEADERS = { "content-type": "application/json" };

    function post(payload: string, headers: Record<string, string>) {
      start();
      app.post("/echo", (request) => request.body);
      return app.inject({ method: "POST", url: "/echo", headers, payload });
    }

    it("answers invalid JSON with a fixed message that does not quote the body", async () => {
      const response = await post(`{"text": ${SECRET}`, JSON_HEADERS);

      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorBody>().error).toMatchObject({
        code: "bad_request",
        message: "The request is not valid.",
      });
      expect(response.body).not.toContain(SECRET);
      expect(logLines.join("\n")).not.toContain(SECRET);
    });

    it("hands an empty JSON body to the route as no body", async () => {
      start();
      app.post("/probe", (request) => ({ bodyIsUndefined: request.body === undefined }));

      const response = await app.inject({
        method: "POST",
        url: "/probe",
        headers: JSON_HEADERS,
        payload: "",
      });

      expect(response.json()).toEqual({ bodyIsUndefined: true });
    });

    it("rejects a prototype-poisoning JSON body", async () => {
      const response = await post('{"__proto__":{"polluted":true}}', JSON_HEADERS);

      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorBody>().error.code).toBe("bad_request");
    });

    it("answers a wrong Content-Length with 400", async () => {
      const response = await post('{"a":1}', { ...JSON_HEADERS, "content-length": "3" });

      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorBody>().error.message).toBe("The request is not valid.");
    });

    it("answers a body over 256 KiB with 413", async () => {
      const response = await post(`"${"a".repeat(LARGE_BODY_BYTES)}"`, JSON_HEADERS);

      expect(response.statusCode).toBe(413);
      expect(response.json<ErrorBody>()).toEqual({
        error: {
          code: "payload_too_large",
          message: "The request body is too large.",
          requestId: response.headers["x-request-id"],
        },
      });
    });

    it("answers a POST with an unsupported content type with 415", async () => {
      const response = await post(SECRET, { "content-type": "application/xml" });

      expect(response.statusCode).toBe(415);
      expect(response.json<ErrorBody>()).toEqual({
        error: {
          code: "unsupported_media_type",
          message: "The request content type is not supported.",
          requestId: response.headers["x-request-id"],
        },
      });
      expect(response.body).not.toContain(SECRET);
    });
  });

  describe("application errors", () => {
    function getThrowing(error: Error) {
      start();
      app.get("/boom", () => {
        throw error;
      });
      return app.inject({ method: "GET", url: "/boom" });
    }

    it("maps a validation error to 400 with its fields", async () => {
      const fields = [{ path: "body.text", code: "too_big" }];

      const response = await getThrowing(new RequestValidationError(fields));

      expect(response.statusCode).toBe(400);
      expect(response.json<ErrorBody>()).toEqual({
        error: {
          code: "validation_failed",
          message: "The request is not valid.",
          requestId: response.headers["x-request-id"],
          fields,
        },
      });
    });

    it.each(Object.keys(SEND_MESSAGE_ERROR_MAPPING) as SendMessageErrorCode[])(
      "maps SendMessageError %s",
      async (code) => {
        const mapping = SEND_MESSAGE_ERROR_MAPPING[code];

        const response = await getThrowing(new SendMessageError(code));

        expect(response.statusCode).toBe(mapping.status);
        expect(response.json<ErrorBody>().error).toMatchObject({
          code: mapping.code,
          message: mapping.message,
        });
      },
    );

    it.each(Object.keys(REPOSITORY_ERROR_MAPPING) as (keyof typeof REPOSITORY_ERROR_MAPPING)[])(
      "maps RepositoryError %s without its id or cause, in the response or the log",
      async (code) => {
        const mapping = REPOSITORY_ERROR_MAPPING[code];
        const error = new RepositoryError(code, "conv_SECRETid");
        Object.assign(error, { cause: new Error(SECRET) });

        const response = await getThrowing(error);

        expect(response.statusCode).toBe(mapping.status);
        expect(response.json<ErrorBody>().error).toMatchObject({
          code: mapping.code,
          message: mapping.message,
        });
        const everything = `${response.body}${logLines.join("\n")}`;
        expect(everything).not.toContain("SECRETid");
        expect(everything).not.toContain(SECRET);
      },
    );

    it("keeps unknown errors as a generic 500 and logs no message of a RepositoryError", async () => {
      const unknownCode = new RepositoryError("nope" as never, "conv_SECRETid");

      const response = await getThrowing(unknownCode);

      expect(response.statusCode).toBe(500);
      expect(response.json<ErrorBody>().error).toMatchObject({
        code: "internal_error",
        message: "Internal server error",
      });
      expect(`${response.body}${logLines.join("\n")}`).not.toContain("SECRETid");
    });

    it("keeps a plain error as a generic 500 without its message", async () => {
      const response = await getThrowing(new Error(SECRET));

      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain(SECRET);
    });

    it("uses a fixed message for another 4xx a handler throws", async () => {
      const response = await getThrowing(Object.assign(new Error(SECRET), { statusCode: 429 }));

      expect(response.statusCode).toBe(429);
      expect(response.json<ErrorBody>().error).toMatchObject({
        code: "too_many_requests",
        message: "Too many requests.",
      });
      expect(response.body).not.toContain(SECRET);
    });
  });
});
