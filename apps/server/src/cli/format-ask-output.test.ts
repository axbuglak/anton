import {
  AuthError,
  MalformedResponseError,
  RateLimitError,
  UnavailableError,
} from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { formatFailure, formatSummary, maskSecrets } from "./format-ask-output.js";

const BASE_SUMMARY = {
  providerId: "ibm-gateway",
  model: "claude-sonnet-5-5",
  finishReason: "stop",
  latencyMs: 812,
  usage: undefined,
  timeToFirstDeltaMs: undefined,
  streamed: false,
} as const;

describe("formatSummary", () => {
  it("lists provider, model, finish reason, latency, tokens and cost", () => {
    const lines = formatSummary({
      ...BASE_SUMMARY,
      usage: { inputTokens: 20, outputTokens: 4, costUsd: 0.00008 },
    });

    expect(lines).toEqual([
      "provider: ibm-gateway",
      "model: claude-sonnet-5-5",
      "finish reason: stop",
      "latency: 812 ms",
      "input tokens: 20",
      "output tokens: 4",
      "cost: $0.000080",
    ]);
  });

  it("adds the time to first delta for streams", () => {
    const lines = formatSummary({ ...BASE_SUMMARY, streamed: true, timeToFirstDeltaMs: 120 });

    expect(lines).toContain("time to first delta: 120 ms");
  });

  it("says usage is not reported on streams, and plainly otherwise", () => {
    expect(formatSummary({ ...BASE_SUMMARY, streamed: true })).toContain(
      "usage: not reported on streams",
    );
    expect(formatSummary(BASE_SUMMARY)).toContain("usage: not reported");
  });
});

describe("formatFailure", () => {
  it("prints kind, retryable flag and the fixed message", () => {
    expect(formatFailure(new AuthError("Gateway rejected the credentials (HTTP 401)"))).toEqual([
      "error: auth retryable=no",
      "Gateway rejected the credentials (HTTP 401)",
    ]);
    expect(formatFailure(new UnavailableError("Gateway is unavailable"))[0]).toBe(
      "error: unavailable retryable=yes",
    );
  });

  it("adds retryAfterMs for a rate limit that has one", () => {
    const lines = formatFailure(new RateLimitError("Rate limited", { retryAfterMs: 3000 }));

    expect(lines).toContain("retry after: 3000 ms");
    expect(formatFailure(new RateLimitError("Rate limited"))).toHaveLength(2);
  });

  it("never prints the cause", () => {
    const error = new MalformedResponseError("Bad reply", { cause: new Error("secret-cause") });

    expect(formatFailure(error).join("\n")).not.toContain("secret-cause");
  });

  it("prints only the class name of an unknown error", () => {
    const lines = formatFailure(new RangeError("contains a secret"));

    expect(lines).toEqual(["error: unexpected failure (RangeError)"]);
  });
});

describe("maskSecrets", () => {
  it("masks every occurrence of every secret", () => {
    expect(maskSecrets("a KEY b KEY c TOKEN", ["KEY", "TOKEN"])).toBe(
      "a [REDACTED] b [REDACTED] c [REDACTED]",
    );
  });

  it("ignores an empty secret", () => {
    expect(maskSecrets("unchanged", [""])).toBe("unchanged");
  });
});
