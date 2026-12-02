import { describe, expect, it } from "vitest";
import {
  ApiError,
  NetworkError,
  ReplayGapError,
  StreamAbandonedError,
  StreamProtocolError,
  UnexpectedResponseError,
  errorFromResponse,
} from "./errors.js";

const SERVER_TEXT = "secret server text";

function envelope(code: string, extra: object = {}): string {
  return JSON.stringify({
    error: { code, message: SERVER_TEXT, requestId: "req_1", ...extra },
  });
}

describe("errorFromResponse", () => {
  it("maps the envelope to an ApiError with code, status, request id and fields", async () => {
    const fields = [{ path: "body.text", code: "too_big" }];
    const error = await errorFromResponse(
      new Response(envelope("validation_failed", { fields }), { status: 400 }),
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(ReplayGapError);
    const apiError = error as ApiError;
    expect(apiError.code).toBe("validation_failed");
    expect(apiError.status).toBe(400);
    expect(apiError.requestId).toBe("req_1");
    expect(apiError.fields).toEqual(fields);
    expect(apiError.name).toBe("ApiError");
  });

  it("maps 410 replay_gap to ReplayGapError", async () => {
    const error = await errorFromResponse(new Response(envelope("replay_gap"), { status: 410 }));

    expect(error).toBeInstanceOf(ReplayGapError);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.name).toBe("ReplayGapError");
  });

  it("keeps a replay_gap code on another status a plain ApiError", async () => {
    const error = await errorFromResponse(new Response(envelope("replay_gap"), { status: 500 }));

    expect(error).not.toBeInstanceOf(ReplayGapError);
  });

  it.each([
    ["a non-JSON body", "<html>bad gateway</html>"],
    ["an empty body", ""],
    ["JSON of another shape", JSON.stringify({ message: SERVER_TEXT })],
    ["an unknown error code", envelope("made_up_code")],
    ["an extra envelope key", envelope("bad_request", { stack: "x" })],
  ])("returns no_error_envelope for %s", async (_name, body) => {
    const error = await errorFromResponse(new Response(body, { status: 502 }));

    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect((error as UnexpectedResponseError).kind).toBe("no_error_envelope");
    expect((error as UnexpectedResponseError).status).toBe(502);
  });

  it("does not accept an oversized body", async () => {
    const padding = "x".repeat(20_000);
    const error = await errorFromResponse(
      new Response(envelope("bad_request", { requestId: padding }), { status: 400 }),
    );

    expect(error).toBeInstanceOf(UnexpectedResponseError);
  });

  it("never echoes the body in the message", async () => {
    const apiError = await errorFromResponse(
      new Response(envelope("bad_request"), { status: 400 }),
    );
    const unexpected = await errorFromResponse(new Response(SERVER_TEXT, { status: 502 }));

    expect(apiError.message).not.toContain(SERVER_TEXT);
    expect(unexpected.message).not.toContain(SERVER_TEXT);
  });
});

describe("error classes", () => {
  const cause = new Error("low level detail");

  const cases: [string, Error][] = [
    ["NetworkError", new NetworkError({ cause })],
    ["StreamAbandonedError", new StreamAbandonedError({ cause })],
    ["StreamProtocolError", new StreamProtocolError({ cause })],
    ["UnexpectedResponseError", new UnexpectedResponseError(200, "invalid_body", { cause })],
  ];

  it.each(cases)("%s has its own name, a fixed message and keeps the cause", (name, error) => {
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe(name);
    expect(error.message).not.toContain("low level detail");
    expect(error.cause).toBe(cause);
  });
});
