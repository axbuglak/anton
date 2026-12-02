import {
  ApiError,
  InvalidArgumentError,
  NetworkError,
  ReplayGapError,
  StreamAbandonedError,
  StreamProtocolError,
  UnexpectedResponseError,
} from "@anton/api-client";
import { API_ERROR_CODES, RUN_ERROR_CODES, SAFE_RUN_ERROR_MESSAGES } from "@anton/shared";
import { describe, expect, it } from "vitest";
import {
  CONNECTION_LOST_ERROR,
  describeError,
  describeReloadableError,
  describeRunError,
} from "./error-messages.js";

const SERVER_TEXT = "<script>alert(1)</script> secret-token";

function apiError(code: (typeof API_ERROR_CODES)[number]): ApiError {
  return new ApiError({ code, status: 400, requestId: "req_1" });
}

describe("describeError", () => {
  it.each(API_ERROR_CODES)("gives %s a fixed, non-empty message", (code) => {
    const described = describeError(apiError(code));
    expect(described.code).toBe(code);
    expect(described.message.length).toBeGreaterThan(0);
  });

  it("describes a replay gap like its code", () => {
    const error = new ReplayGapError({ code: "replay_gap", status: 410, requestId: "req_1" });
    expect(describeError(error).code).toBe("replay_gap");
  });

  it("never carries text from the thrown error", () => {
    const errors = [
      apiError("internal_error"),
      new NetworkError({ cause: new Error(SERVER_TEXT) }),
      new UnexpectedResponseError(500, "invalid_body", { cause: new Error(SERVER_TEXT) }),
      new StreamAbandonedError({ cause: new Error(SERVER_TEXT) }),
      new StreamProtocolError({ cause: new Error(SERVER_TEXT) }),
      new InvalidArgumentError(SERVER_TEXT),
      new Error(SERVER_TEXT),
      SERVER_TEXT,
    ];
    for (const error of errors) {
      const { message } = describeError(error);
      expect(message).not.toContain("script");
      expect(message).not.toContain("secret");
    }
  });

  it("marks an unreachable server as retryable, a lost stream as reload only", () => {
    expect(describeError(new NetworkError())).toMatchObject({ code: "network", retryable: true });
    for (const error of [new StreamAbandonedError(), new StreamProtocolError()]) {
      expect(describeError(error)).toMatchObject({
        code: "connection_lost",
        retryable: false,
        reloadable: true,
      });
    }
  });

  it("gives invalid_text its own message, different from the oversize one", () => {
    const invalidText = describeError(apiError("invalid_text"));
    const tooLong = describeError(apiError("validation_failed"));

    expect(invalidText.message).toBe(
      "The message contains characters that are not allowed (invisible or control characters).",
    );
    expect(invalidText.message).not.toBe(tooLong.message);
    expect(tooLong.message).toContain("too long");
  });

  it("never offers a retry for the same request when the cause is the input", () => {
    for (const code of ["invalid_text", "validation_failed", "payload_too_large"] as const) {
      expect(describeError(apiError(code)).retryable).toBe(false);
    }
  });

  it("does not offer a retry for input the server rejected", () => {
    expect(describeError(apiError("validation_failed")).retryable).toBe(false);
    expect(describeError(apiError("invalid_text")).retryable).toBe(false);
  });

  it("falls back to a generic message for anything else", () => {
    expect(describeError(new Error(SERVER_TEXT))).toEqual({
      code: "unknown",
      message: "Something went wrong.",
      retryable: false,
    });
    expect(describeError(undefined).message).toBe("Something went wrong.");
  });
});

describe("describeReloadableError", () => {
  it("never offers a retry and always offers a reload", () => {
    const errors = [
      apiError("internal_error"),
      apiError("sse_capacity"),
      apiError("shutting_down"),
      new Error(SERVER_TEXT),
    ];
    for (const error of errors) {
      expect(describeReloadableError(error)).toMatchObject({ retryable: false, reloadable: true });
    }
  });

  it("treats an unreachable server as a lost connection", () => {
    expect(describeReloadableError(new NetworkError())).toEqual(CONNECTION_LOST_ERROR);
  });

  it("keeps an unexpected error as unknown, with fixed text", () => {
    const described = describeReloadableError(new Error(SERVER_TEXT));
    expect(described.code).toBe("unknown");
    expect(described.message).not.toContain("script");
  });
});

describe("describeRunError", () => {
  it.each(RUN_ERROR_CODES)("uses the fixed message for %s, not the payload's", (code) => {
    const described = describeRunError({ code, message: SERVER_TEXT, retryable: true });
    expect(described.message).toBe(SAFE_RUN_ERROR_MESSAGES[code]);
    expect(described).toMatchObject({ code, retryable: true });
  });
});
