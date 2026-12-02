import {
  AuthError,
  CancelledError,
  InvalidRequestError,
  MalformedResponseError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
  UnsupportedCapabilityError,
} from "@anton/model-providers";
import { SAFE_RUN_ERROR_MESSAGES } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { toRunError } from "./map-provider-error.js";

const SECRET = "SECRET-MARKER-sk-12345";

type ProviderErrorFactory = (message: string, options: { cause: unknown }) => ProviderError;

const MAPPED_CASES: ReadonlyArray<readonly [string, ProviderErrorFactory, string]> = [
  ["auth", (m, o) => new AuthError(m, o), "auth"],
  ["rate-limit", (m, o) => new RateLimitError(m, o), "rate-limit"],
  ["timeout", (m, o) => new TimeoutError(m, o), "timeout"],
  ["invalid-request", (m, o) => new InvalidRequestError(m, o), "invalid-request"],
  ["unavailable", (m, o) => new UnavailableError(m, o), "unavailable"],
  ["malformed-response", (m, o) => new MalformedResponseError(m, o), "malformed-response"],
];

describe("toRunError", () => {
  it.each(MAPPED_CASES)(
    "maps a %s error to the safe error of the same code",
    (_kind, create, code) => {
      const error = create(`upstream said ${SECRET}`, { cause: new Error(SECRET) });
      const result = toRunError(error);

      expect(result.code).toBe(code);
      expect(result.message).toBe(SAFE_RUN_ERROR_MESSAGES[result.code]);
      expect(result.retryable).toBe(error.retryable);
      expect(JSON.stringify(result)).not.toContain(SECRET);
    },
  );

  it("maps an error kind unknown to this build to a non-retryable internal error", () => {
    class FutureKindError extends ProviderError {
      readonly kind = "future-kind" as never;
      readonly retryable = true;
    }

    expect(toRunError(new FutureKindError(SECRET))).toEqual({
      code: "internal",
      message: SAFE_RUN_ERROR_MESSAGES.internal,
      retryable: false,
    });
  });

  it("follows the retryable flag of the instance", () => {
    expect(toRunError(new RateLimitError("x")).retryable).toBe(true);
    expect(toRunError(new AuthError("x")).retryable).toBe(false);
  });

  it.each([
    ["a cancelled error", new CancelledError(SECRET)],
    ["an unsupported capability error", new UnsupportedCapabilityError("p", "streaming")],
    ["a plain Error", new Error(SECRET)],
    ["a TypeError", new TypeError(SECRET)],
    ["a string", SECRET],
    ["null", null],
    ["undefined", undefined],
    ["an object", { kind: "auth", retryable: true, message: SECRET }],
  ])("maps %s to a non-retryable internal error", (_name, error) => {
    const result = toRunError(error);

    expect(result).toEqual({
      code: "internal",
      message: SAFE_RUN_ERROR_MESSAGES.internal,
      retryable: false,
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});
