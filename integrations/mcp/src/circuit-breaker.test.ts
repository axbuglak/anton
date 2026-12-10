import { describe, expect, it } from "vitest";
import { createCircuitBreaker } from "./circuit-breaker.js";

function setup(failureThreshold = 3, openMs = 1000) {
  const clock = { t: 0 };
  const breaker = createCircuitBreaker({ failureThreshold, openMs, now: () => clock.t });
  return { breaker, clock };
}
type Breaker = ReturnType<typeof setup>["breaker"];

function acquire(breaker: Breaker): number {
  const ticket = breaker.tryAcquire();
  if (ticket === undefined) throw new Error("expected a ticket");
  return ticket;
}

function fail(breaker: Breaker, times: number): void {
  for (let i = 0; i < times; i += 1) breaker.recordFailure(acquire(breaker));
}

describe("circuit breaker", () => {
  it("starts closed and allows every call", () => {
    const { breaker } = setup();
    expect(breaker.state()).toBe("closed");
    expect(breaker.tryAcquire()).toBeDefined();
    expect(breaker.tryAcquire()).toBeDefined();
  });

  it("opens after the threshold of consecutive failures and then fails fast", () => {
    const { breaker } = setup(3);
    fail(breaker, 2);
    expect(breaker.state()).toBe("closed");
    fail(breaker, 1);
    expect(breaker.state()).toBe("open");
    expect(breaker.tryAcquire()).toBeUndefined();
  });

  it("a success resets the consecutive count", () => {
    const { breaker } = setup(3);
    fail(breaker, 2);
    breaker.recordSuccess(acquire(breaker));
    fail(breaker, 2);
    expect(breaker.state()).toBe("closed");
  });

  it("stays open until openMs has passed, then allows exactly one probe", () => {
    const { breaker, clock } = setup(1, 1000);
    fail(breaker, 1);
    clock.t = 999;
    expect(breaker.tryAcquire()).toBeUndefined();
    clock.t = 1000;
    expect(breaker.tryAcquire()).toBeDefined();
    expect(breaker.state()).toBe("half_open");
    expect(breaker.tryAcquire()).toBeUndefined();
    expect(breaker.tryAcquire()).toBeUndefined();
  });

  it("a successful probe closes the circuit", () => {
    const { breaker, clock } = setup(1, 1000);
    fail(breaker, 1);
    clock.t = 1000;
    breaker.recordSuccess(acquire(breaker));
    expect(breaker.state()).toBe("closed");
    expect(breaker.tryAcquire()).toBeDefined();
    expect(breaker.tryAcquire()).toBeDefined();
  });

  it("a failed probe reopens it for a full openMs from the failure", () => {
    const { breaker, clock } = setup(1, 1000);
    fail(breaker, 1);
    clock.t = 1500;
    breaker.recordFailure(acquire(breaker));
    expect(breaker.state()).toBe("open");
    clock.t = 2499;
    expect(breaker.tryAcquire()).toBeUndefined();
    clock.t = 2500;
    expect(breaker.tryAcquire()).toBeDefined();
  });

  it("a stale success from before the circuit opened cannot close a half-open circuit", () => {
    const { breaker, clock } = setup(1, 1000);
    const slow = acquire(breaker);
    const quick = acquire(breaker);
    breaker.recordFailure(quick);
    expect(breaker.state()).toBe("open");
    clock.t = 1000;
    const probe = acquire(breaker);
    expect(breaker.state()).toBe("half_open");
    breaker.recordSuccess(slow);
    expect(breaker.state()).toBe("half_open");
    breaker.recordFailure(probe);
    expect(breaker.state()).toBe("open");
  });

  it("a stale failure or success while open changes nothing", () => {
    const { breaker } = setup(1, 1000);
    const slow = acquire(breaker);
    breaker.recordFailure(acquire(breaker));
    breaker.recordSuccess(slow);
    breaker.recordFailure(slow);
    expect(breaker.state()).toBe("open");
    expect(breaker.tryAcquire()).toBeUndefined();
  });

  it("a backwards clock step cannot keep the circuit open for good", () => {
    const { breaker, clock } = setup(1, 1000);
    clock.t = 10_000;
    fail(breaker, 1);
    clock.t = 5_000;
    expect(breaker.tryAcquire()).toBeUndefined();
    // Re-anchored at the earlier time: one window later the probe is allowed.
    clock.t = 5_999;
    expect(breaker.tryAcquire()).toBeUndefined();
    clock.t = 6_000;
    expect(breaker.tryAcquire()).toBeDefined();
  });

  it("restarts the failure count after a closed probe", () => {
    const { breaker, clock } = setup(2, 100);
    fail(breaker, 2);
    clock.t = 100;
    breaker.recordSuccess(acquire(breaker));
    fail(breaker, 1);
    expect(breaker.state()).toBe("closed");
  });

  it("rejects nonsense options", () => {
    const now = () => 0;
    expect(() => createCircuitBreaker({ failureThreshold: 0, openMs: 1, now })).toThrow(RangeError);
    expect(() => createCircuitBreaker({ failureThreshold: 1, openMs: 0, now })).toThrow(RangeError);
  });
});
