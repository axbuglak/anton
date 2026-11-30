import { describe, expect, it } from "vitest";
import {
  AuthError,
  CancelledError,
  InvalidRequestError,
  MalformedResponseError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
} from "./errors.js";

const ERROR_CASES = [
  { create: () => new AuthError("x"), kind: "auth", retryable: false },
  { create: () => new RateLimitError("x"), kind: "rate-limit", retryable: true },
  { create: () => new TimeoutError("x"), kind: "timeout", retryable: true },
  { create: () => new InvalidRequestError("x"), kind: "invalid-request", retryable: false },
  { create: () => new UnavailableError("x"), kind: "unavailable", retryable: true },
  { create: () => new MalformedResponseError("x"), kind: "malformed-response", retryable: false },
  { create: () => new CancelledError("x"), kind: "cancelled", retryable: false },
] as const;

describe("ProviderError hierarchy", () => {
  it.each(ERROR_CASES)("$kind has retryable=$retryable", ({ create, kind, retryable }) => {
    const error = create();

    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toBeInstanceOf(Error);
    expect(error.kind).toBe(kind);
    expect(error.retryable).toBe(retryable);
  });

  it("names each error after its class", () => {
    expect(new AuthError("x").name).toBe("AuthError");
    expect(new RateLimitError("x").name).toBe("RateLimitError");
  });

  it("keeps the cause", () => {
    const cause = new Error("socket closed");

    expect(new UnavailableError("gateway down", { cause }).cause).toBe(cause);
  });

  it("carries the retry-after hint on rate-limit errors", () => {
    expect(new RateLimitError("slow down", { retryAfterMs: 1500 }).retryAfterMs).toBe(1500);
    expect(new RateLimitError("slow down").retryAfterMs).toBeUndefined();
  });
});
