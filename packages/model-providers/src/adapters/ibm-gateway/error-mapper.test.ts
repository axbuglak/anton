import { describe, expect, it } from "vitest";
import {
  AuthError,
  InvalidRequestError,
  MalformedResponseError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
} from "../../contracts/index.js";
import type { ProviderError, ProviderErrorKind } from "../../contracts/index.js";
import { mapHttpFailure, parseRetryAfterMs } from "./error-mapper.js";
import { fixtureHeaders, loadFixture } from "./testing/load-fixture.js";

const NO_HEADERS = { get: (): string | null => null };

function headersWith(values: Record<string, string>): { get(name: string): string | null } {
  return { get: (name) => values[name.toLowerCase()] ?? null };
}

interface StatusRow {
  readonly source: "observed" | "UNOBSERVED";
  readonly status: number;
  readonly kind: ProviderErrorKind;
  readonly errorClass: new (message: string) => ProviderError;
  readonly retryable: boolean;
}

const STATUS_ROWS: readonly StatusRow[] = [
  { source: "observed", status: 401, kind: "auth", errorClass: AuthError, retryable: false },
  { source: "observed", status: 403, kind: "auth", errorClass: AuthError, retryable: false },
  {
    source: "observed",
    status: 400,
    kind: "invalid-request",
    errorClass: InvalidRequestError,
    retryable: false,
  },
  {
    source: "UNOBSERVED",
    status: 404,
    kind: "invalid-request",
    errorClass: InvalidRequestError,
    retryable: false,
  },
  {
    source: "UNOBSERVED",
    status: 413,
    kind: "invalid-request",
    errorClass: InvalidRequestError,
    retryable: false,
  },
  {
    source: "UNOBSERVED",
    status: 422,
    kind: "invalid-request",
    errorClass: InvalidRequestError,
    retryable: false,
  },
  { source: "UNOBSERVED", status: 408, kind: "timeout", errorClass: TimeoutError, retryable: true },
  {
    source: "UNOBSERVED",
    status: 429,
    kind: "rate-limit",
    errorClass: RateLimitError,
    retryable: true,
  },
  {
    source: "UNOBSERVED",
    status: 500,
    kind: "unavailable",
    errorClass: UnavailableError,
    retryable: true,
  },
  {
    source: "UNOBSERVED",
    status: 502,
    kind: "unavailable",
    errorClass: UnavailableError,
    retryable: true,
  },
  {
    source: "UNOBSERVED",
    status: 503,
    kind: "unavailable",
    errorClass: UnavailableError,
    retryable: true,
  },
  {
    source: "UNOBSERVED",
    status: 504,
    kind: "unavailable",
    errorClass: UnavailableError,
    retryable: true,
  },
  {
    source: "UNOBSERVED",
    status: 599,
    kind: "unavailable",
    errorClass: UnavailableError,
    retryable: true,
  },
  {
    source: "UNOBSERVED",
    status: 302,
    kind: "malformed-response",
    errorClass: MalformedResponseError,
    retryable: false,
  },
  {
    source: "UNOBSERVED",
    status: 204,
    kind: "malformed-response",
    errorClass: MalformedResponseError,
    retryable: false,
  },
  {
    source: "UNOBSERVED",
    status: 600,
    kind: "malformed-response",
    errorClass: MalformedResponseError,
    retryable: false,
  },
];

describe("mapHttpFailure", () => {
  it.each(STATUS_ROWS)("maps $status ($source) to $kind", (row) => {
    const error = mapHttpFailure(row.status, NO_HEADERS);

    expect(error).toBeInstanceOf(row.errorClass);
    expect(error.kind).toBe(row.kind);
    expect(error.retryable).toBe(row.retryable);
    expect(error.message).toBe(`Gateway returned HTTP ${String(row.status)}`);
    expect(error.cause).toBeUndefined();
  });

  it.each(["error-invalid-key", "error-unknown-model"])(
    "maps the observed %s fixture to AuthError",
    (name) => {
      const fixture = loadFixture(name);

      const error = mapHttpFailure(fixture.response.status, fixtureHeaders(fixture));

      expect(error).toBeInstanceOf(AuthError);
    },
  );

  it("carries the Retry-After hint on a 429 (UNOBSERVED)", () => {
    const error = mapHttpFailure(429, headersWith({ "retry-after": "3" }));

    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ retryAfterMs: 3000 });
  });

  it("leaves retryAfterMs absent on a 429 without a usable hint (UNOBSERVED)", () => {
    const error = mapHttpFailure(429, headersWith({ "retry-after": "soon" }));

    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toHaveProperty("retryAfterMs", undefined);
  });

  it("never exposes an upstream body: it takes none, so a planted canary cannot reach the error", () => {
    // The signature is (status, headers). The canary sits in a header and in the fixture body that
    // the caller holds, and neither may show up in the message, cause or serialized form.
    const canary = "sk-planted-canary-1234567890";
    const headers = headersWith({ "x-echo": canary, "retry-after": "1" });

    for (const row of STATUS_ROWS) {
      const error = mapHttpFailure(row.status, headers);
      expect(error.message).not.toContain(canary);
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify([error.message, error.stack, error.name])).not.toContain(canary);
    }
    expect(mapHttpFailure.length).toBe(2);
  });
});

describe("parseRetryAfterMs", () => {
  const rows: ReadonlyArray<readonly [string | null, number | undefined]> = [
    ["0", 0],
    ["1", 1000],
    ["120", 120_000],
    ["1.5", 1500],
    ["0.25", 250],
    [" 2 ", 2000],
    [null, undefined],
    ["", undefined],
    ["Wed, 21 Oct 2026 07:28:00 GMT", undefined],
    ["soon", undefined],
    ["-1", undefined],
    ["1e3", undefined],
    ["1,5", undefined],
    ["Infinity", undefined],
  ];

  it.each(rows)("parses %j as %j", (value, expected) => {
    expect(parseRetryAfterMs(value)).toBe(expected);
  });
});
