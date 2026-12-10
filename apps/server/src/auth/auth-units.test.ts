import type { AuthStore, Clock } from "@anton/domain";
import { vi } from "vitest";
import { describe, expect, it } from "vitest";
import { clearSessionCookie, readSessionCookie, sessionSetCookie } from "./cookies.js";
import { createLockoutLimiter, createWindowLimiter } from "./lockout-limiter.js";
import { announceSetupToken, SETUP_TOKEN_LINE_PREFIX } from "./setup-token.js";
import { generateSessionToken, hashToken } from "./tokens.js";

function manualClock(): Clock & { advance(ms: number): void } {
  let nowMs = 1_000_000;
  return { now: () => new Date(nowMs), advance: (ms) => (nowMs += ms) };
}

describe("tokens", () => {
  it("makes 256-bit url-safe tokens and a stable SHA-256 hash", () => {
    const a = generateSessionToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateSessionToken()).not.toBe(a);
    expect(hashToken("x")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken("x")).toBe(hashToken("x"));
  });
});

describe("cookies", () => {
  it("uses the __Host- prefix with Secure only where Secure applies", () => {
    expect(sessionSetCookie("t".repeat(43), true, 60_000)).toMatch(
      /^__Host-anton_session=.*Secure/,
    );
    const plain = sessionSetCookie("t".repeat(43), false, 60_000);
    expect(plain).not.toContain("Secure");
    expect(plain).toContain("HttpOnly");
    expect(plain).toContain("SameSite=Strict");
    expect(clearSessionCookie(true)).toContain("Max-Age=0");
  });

  it("reads only a single well-formed cookie of the right name", () => {
    const token = "a".repeat(43);
    expect(readSessionCookie(`x=1; anton_session=${token}`, false)).toBe(token);
    expect(readSessionCookie(`anton_session=${token}`, true)).toBeUndefined();
    expect(
      readSessionCookie(`anton_session=${token}; anton_session=${token}`, false),
    ).toBeUndefined();
    expect(readSessionCookie("anton_session=short", false)).toBeUndefined();
    expect(readSessionCookie(undefined, false)).toBeUndefined();
  });
});

describe("lockout limiter", () => {
  it("locks after N failures with doubling backoff, and a success resets", () => {
    const clock = manualClock();
    const limiter = createLockoutLimiter({
      clock,
      maxFailures: 3,
      baseLockMs: 1000,
      maxLockMs: 4000,
    });
    for (let i = 0; i < 2; i += 1) limiter.recordFailure("k");
    expect(limiter.check("k").allowed).toBe(true);
    limiter.recordFailure("k");
    expect(limiter.check("k")).toEqual({ allowed: false, retryAfterSeconds: 1 });
    clock.advance(1001);
    expect(limiter.check("k").allowed).toBe(true);
    limiter.recordFailure("k");
    expect(limiter.check("k")).toEqual({ allowed: false, retryAfterSeconds: 2 });
    clock.advance(2001);
    limiter.recordFailure("k");
    limiter.recordFailure("k");
    expect(limiter.check("k")).toEqual({ allowed: false, retryAfterSeconds: 4 });
    limiter.recordSuccess("k");
    expect(limiter.check("k").allowed).toBe(true);
  });

  it("stays bounded: keys beyond the cap are not tracked", () => {
    const limiter = createLockoutLimiter({
      clock: manualClock(),
      maxFailures: 1,
      baseLockMs: 1000,
      maxLockMs: 1000,
    });
    for (let i = 0; i < 100; i += 1) limiter.recordFailure(`k${String(i)}`);
    expect(limiter.check("k0").allowed).toBe(false);
    expect(limiter.check("k99").allowed).toBe(true);
  });

  it("the window limiter brakes a burst and recovers", () => {
    const clock = manualClock();
    const take = createWindowLimiter({ clock, maxRequests: 2, windowMs: 1000 });
    expect([take().allowed, take().allowed, take().allowed]).toEqual([true, true, false]);
    clock.advance(1000);
    expect(take().allowed).toBe(true);
  });
});

describe("announceSetupToken", () => {
  function storeStub(hasOwner: boolean): AuthStore & { issued: string[] } {
    const issued: string[] = [];
    return {
      issued,
      hasActiveWebSession: () => hasOwner,
      issueSetupToken: ({ tokenHash }: { tokenHash: string }) => {
        issued.push(tokenHash);
        return true;
      },
    } as unknown as AuthStore & { issued: string[] };
  }

  it("shows the raw token once and stores only its hash", () => {
    const store = storeStub(false);
    const lines: string[] = [];
    expect(announceSetupToken({ store, clock: manualClock(), show: (l) => lines.push(l) })).toBe(
      true,
    );
    const token = (lines[0] ?? "").slice(SETUP_TOKEN_LINE_PREFIX.length).split(" ")[0] ?? "";
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(store.issued).toEqual([hashToken(token)]);
    expect(store.issued[0]).not.toContain(token);
  });

  it("shows nothing while a session is active", () => {
    const lines: string[] = [];
    expect(
      announceSetupToken({
        store: storeStub(true),
        clock: manualClock(),
        show: (l) => lines.push(l),
      }),
    ).toBe(false);
    expect(lines).toEqual([]);
  });
});

describe("session streams expiry", () => {
  it("destroys the response when the session ends, with an injected timer", async () => {
    const { EventEmitter } = await import("node:events");
    const { createSessionStreams } = await import("./session-streams.js");
    let now = 0;
    const timers: { cb: () => void; at: number; cleared: boolean }[] = [];
    const streams = createSessionStreams({
      nowMs: () => now,
      setTimer: (cb, delay) => {
        const t = { cb, at: now + delay, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimer: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
    });
    const response = Object.assign(new EventEmitter(), { destroy: () => response.emit("close") });
    const destroy = vi.spyOn(response, "destroy");
    streams.register("ses_1", response as never, 1000);
    expect(timers[0]?.at).toBe(1000);
    now = 1000;
    timers[0]?.cb();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(timers[0]?.cleared).toBe(true);
  });
});
