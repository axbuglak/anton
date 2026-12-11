import type { CallEvent } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { createProviderMetrics } from "./provider-metrics.js";

const START = new Date("2026-06-01T10:00:00.000Z");

function event(overrides: Partial<CallEvent> = {}): CallEvent {
  return { providerId: "p", model: "m", latencyMs: 100, attempt: 1, status: 200, ...overrides };
}

describe("provider metrics", () => {
  it("counts calls and errors by closed kind, with nearest-rank percentiles", () => {
    const metrics = createProviderMetrics({ now: () => START });
    for (let latency = 1; latency <= 100; latency += 1)
      metrics.record(event({ latencyMs: latency }));
    metrics.record(event({ errorKind: "rate_limited", latencyMs: 5 }));
    metrics.record(event({ status: 503, latencyMs: 5 }));
    const snapshot = metrics.snapshot();
    expect(snapshot.since).toBe(START.toISOString());
    expect(snapshot.calls).toBe(102);
    expect(snapshot.errors).toBe(2);
    expect(snapshot.errorsByKind).toEqual({ rate_limited: 1, http_503: 1 });
    expect(snapshot.latencyMs).toMatchObject({ samples: 102, p50: 49, p95: 95 });
  });

  it("has null percentiles before any call", () => {
    expect(createProviderMetrics({ now: () => START }).snapshot().latencyMs).toEqual({
      samples: 0,
      p50: null,
      p95: null,
    });
  });

  it("keeps a bounded ring and folds an odd error kind into other", () => {
    const metrics = createProviderMetrics({ now: () => START, capacity: 3 });
    for (const latency of [1, 2, 3, 4]) metrics.record(event({ latencyMs: latency }));
    expect(metrics.snapshot().latencyMs.samples).toBe(3);
    metrics.record(event({ errorKind: "Bad Kind: https://x.test/?key=SECRET" }));
    const json = JSON.stringify(metrics.snapshot());
    expect(json).not.toContain("SECRET");
    expect(metrics.snapshot().errorsByKind).toEqual({ other: 1 });
  });
});
