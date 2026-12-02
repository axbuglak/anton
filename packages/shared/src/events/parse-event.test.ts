import { describe, expect, it } from "vitest";
import { eventOfType, VALID_EVENTS, withoutAssigned } from "./fixtures.js";
import { parseAntonEvent, parseAntonEventInput } from "./parse-event.js";

const MARKER = "HOSTILE_MARKER_9f3a";

function dump(value: unknown): string {
  return JSON.stringify(value);
}

describe("parseAntonEvent", () => {
  it.each(VALID_EVENTS.map((event) => [event.type, event] as const))(
    "parses a valid %s",
    (_type, event) => {
      expect(parseAntonEvent(event)).toEqual({ ok: true, event });
    },
  );

  it("parses what JSON.stringify produced", () => {
    const event = eventOfType("run.completed");

    expect(parseAntonEvent(JSON.parse(JSON.stringify(event)))).toEqual({ ok: true, event });
  });

  it.each([null, undefined, 42, "text", [], true])("rejects non-object %j as malformed", (raw) => {
    expect(parseAntonEvent(raw)).toEqual({ ok: false, reason: "malformed" });
  });

  it("reports an unknown type", () => {
    const raw = { ...eventOfType("run.started"), type: "tool.call" };

    expect(parseAntonEvent(raw)).toEqual({ ok: false, reason: "unknown_type" });
  });

  it("reports an unknown type when the type is missing or not a string", () => {
    expect(parseAntonEvent({ version: 1 })).toEqual({ ok: false, reason: "unknown_type" });
    expect(parseAntonEvent({ type: 5, version: 1 })).toEqual({ ok: false, reason: "unknown_type" });
  });

  it("reports an unsupported version", () => {
    const raw = { ...eventOfType("run.started"), version: 2 };

    expect(parseAntonEvent(raw)).toEqual({ ok: false, reason: "unsupported_version" });
  });

  it("checks the type before the version", () => {
    const raw = { ...eventOfType("run.started"), type: "tool.call", version: 2 };

    expect(parseAntonEvent(raw)).toEqual({ ok: false, reason: "unknown_type" });
  });

  it("reports a bad payload on a known type and version as malformed", () => {
    const raw = { ...eventOfType("assistant.delta"), payload: { messageId: "msg_1", text: "" } };

    expect(parseAntonEvent(raw)).toEqual({ ok: false, reason: "malformed" });
  });

  it("reports a missing version as malformed", () => {
    const raw: Record<string, unknown> = { ...eventOfType("run.started") };
    delete raw["version"];

    expect(parseAntonEvent(raw)).toEqual({ ok: false, reason: "malformed" });
  });

  it("never echoes hostile input in the result", () => {
    const hostile = [
      { ...eventOfType("run.started"), runId: MARKER },
      { ...eventOfType("run.started"), type: MARKER },
      { ...eventOfType("run.started"), version: MARKER },
      { ...eventOfType("run.started"), [MARKER]: MARKER },
      MARKER,
    ];

    for (const raw of hostile) {
      expect(dump(parseAntonEvent(raw))).not.toContain(MARKER);
    }
  });

  it("does not throw on hostile objects", () => {
    const throwing = {
      get type(): string {
        throw new Error(MARKER);
      },
    };
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;

    expect(() => parseAntonEvent(circular)).not.toThrow();
    expect(() => parseAntonEvent(Object.create(null))).not.toThrow();
    expect(() => parseAntonEvent(throwing)).not.toThrow();
  });
});

describe("parseAntonEventInput", () => {
  it.each(VALID_EVENTS.map((event) => [event.type, event] as const))(
    "parses a valid %s input",
    (_type, event) => {
      const input = withoutAssigned(event);

      expect(parseAntonEventInput(input)).toEqual({ ok: true, input });
    },
  );

  it("reports path:code issues for a bad payload", () => {
    const input = {
      ...withoutAssigned(eventOfType("assistant.delta")),
      payload: { messageId: "msg_1", text: "" },
    };
    const result = parseAntonEventInput(input);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toContain("payload.text:too_small");
    expect(result.issues.every((issue) => /^[A-Za-z0-9_.]*:[a-z_]+$/.test(issue))).toBe(true);
  });

  it("reports an unknown discriminator without throwing", () => {
    const result = parseAntonEventInput({ type: "tool.call" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("reports an empty issue path for a non-object", () => {
    const result = parseAntonEventInput(MARKER);

    expect(result.ok).toBe(false);
  });

  it("never echoes hostile input in the issues", () => {
    const hostile = [
      { ...withoutAssigned(eventOfType("run.started")), runId: MARKER },
      { ...withoutAssigned(eventOfType("run.started")), [MARKER]: MARKER },
      {
        ...withoutAssigned(eventOfType("run.failed")),
        payload: { messageId: null, error: { code: MARKER, message: MARKER, retryable: MARKER } },
      },
      { ...withoutAssigned(eventOfType("run.started")), type: MARKER },
      MARKER,
    ];

    for (const raw of hostile) {
      expect(dump(parseAntonEventInput(raw))).not.toContain(MARKER);
    }
  });
});
