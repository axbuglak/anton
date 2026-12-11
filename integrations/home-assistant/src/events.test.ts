import { describe, expect, it } from "vitest";
import type { HaStateChange } from "./client.js";
import {
  createEntityRateLimiter,
  eventIdOf,
  ruleFires,
  stateChangedPayloadSchema,
  toStateChangedEvent,
} from "./events.js";

const CHANGE: HaStateChange = {
  entityId: "sensor.temp",
  oldState: "20",
  newState: "31",
  lastUpdated: "2026-12-11T10:00:00.000000+00:00",
  contextId: "ctx-1",
  occurredAt: "2026-12-11T10:00:00.000Z",
};

describe("state change events", () => {
  it("the event id is deterministic and depends on the entity, time, context and state", () => {
    expect(eventIdOf(CHANGE)).toBe(eventIdOf({ ...CHANGE, oldState: "99", occurredAt: "x" }));
    expect(eventIdOf(CHANGE)).not.toBe(eventIdOf({ ...CHANGE, entityId: "sensor.other" }));
    expect(eventIdOf(CHANGE)).not.toBe(eventIdOf({ ...CHANGE, contextId: "ctx-2" }));
    expect(eventIdOf(CHANGE)).not.toBe(eventIdOf({ ...CHANGE, newState: "32" }));
    expect(eventIdOf(CHANGE)).toMatch(/^ha\.[0-9a-f]{40}$/);
  });

  it("the payload holds the entity id and the states only, no attribute", () => {
    const event = toStateChangedEvent(CHANGE);
    expect(event?.payload).toEqual({ entityId: "sensor.temp", state: "31", previousState: "20" });
    expect(stateChangedPayloadSchema.safeParse({ ...event?.payload, attributes: {} }).success).toBe(
      false,
    );
  });

  it("a removed entity and a change with no time or context make no event", () => {
    expect(toStateChangedEvent({ ...CHANGE, newState: null })).toBeNull();
    expect(toStateChangedEvent({ ...CHANGE, lastUpdated: "", contextId: "" })).toBeNull();
  });

  it("limits events per entity per minute on an injected clock", () => {
    let now = 0;
    const limiter = createEntityRateLimiter(() => now, 3);
    expect([1, 2, 3, 4].map(() => limiter.allow("sensor.a"))).toEqual([true, true, true, false]);
    expect(limiter.allow("sensor.b")).toBe(true);
    now = 61_000;
    expect(limiter.allow("sensor.a")).toBe(true);
  });
});

describe("notify rules", () => {
  const above = { id: "hot", entityId: "sensor.temp", above: 30 };
  it("fires when the condition starts to hold, not while it keeps holding", () => {
    const at = (state: string, previousState: string | null) => ({
      entityId: "sensor.temp",
      state,
      previousState,
    });
    expect(ruleFires(above, at("31", "20"))).toBe(true);
    expect(ruleFires(above, at("32", "31"))).toBe(false);
    expect(ruleFires(above, at("29", "31"))).toBe(false);
    expect(ruleFires(above, at("31", null))).toBe(true);
    expect(ruleFires(above, { ...at("31", "20"), entityId: "sensor.other" })).toBe(false);
  });

  it("a non-numeric state never satisfies a numeric rule", () => {
    expect(
      ruleFires(above, { entityId: "sensor.temp", state: "unavailable", previousState: "20" }),
    ).toBe(false);
    expect(ruleFires(above, { entityId: "sensor.temp", state: "", previousState: "20" })).toBe(
      false,
    );
  });

  it("hex, exponent and other non-decimal strings are not numbers", () => {
    for (const state of ["0x1F", "1e3", "Infinity", "-", "1.", ".5", " "]) {
      expect(ruleFires(above, { entityId: "sensor.temp", state, previousState: "20" }), state).toBe(
        false,
      );
    }
  });

  it("a becomes rule matches the exact state word", () => {
    const rule = { id: "door", entityId: "binary_sensor.door", becomes: "on" };
    expect(
      ruleFires(rule, { entityId: "binary_sensor.door", state: "on", previousState: "off" }),
    ).toBe(true);
    expect(
      ruleFires(rule, { entityId: "binary_sensor.door", state: "off", previousState: "on" }),
    ).toBe(false);
  });
});
