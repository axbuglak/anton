import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createPinoLogger } from "../logging/create-logger.js";
import { buildApp } from "./build-app.js";
import {
  sendErrorResponse,
  type DirectErrorCode,
  type DirectErrorStatus,
  type ErrorBody,
} from "./error-handling.js";

const CASES: readonly (readonly [DirectErrorStatus, DirectErrorCode])[] = [
  [400, "bad_request"],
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
