import { describe, expect, it } from "vitest";
import { EventBusError, type EventBusErrorCode } from "./event-bus.js";

const CODES: readonly EventBusErrorCode[] = [
  "invalid_event",
  "run_closed",
  "run_limit",
  "bus_closed",
];

// Domain has no Node types, so this stands in for util.inspect: message, stack and every own property.
function dumpError(error: Error): string {
  return JSON.stringify(error, Object.getOwnPropertyNames(error));
}

const HOSTILE_RUN_ID = "run_SECRET\nforged line";

describe("EventBusError", () => {
  it("has a distinct non-empty fixed message per code", () => {
    const messages = CODES.map((code) => new EventBusError(code).message);

    expect(messages.every((message) => message.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(CODES.length);
  });

  it("carries the code, its class name and an empty issue list by default", () => {
    const error = new EventBusError("run_closed");

    expect(error.code).toBe("run_closed");
    expect(error.name).toBe("EventBusError");
    expect(error.issues).toEqual([]);
    expect(error).toBeInstanceOf(Error);
  });

  it("preserves safe issues", () => {
    const issues = ["payload.text:too_big", "runId:invalid_format"];

    expect(new EventBusError("invalid_event", issues).issues).toEqual(issues);
  });

  it("drops issues that are not a path and a code, and caps the list", () => {
    const many = Array.from({ length: 50 }, (_, index) => `payload.field${String(index)}:invalid`);
    const error = new EventBusError("invalid_event", [HOSTILE_RUN_ID, "ok:code", ...many]);

    expect(error.issues[0]).toBe("ok:code");
    expect(error.issues.length).toBe(20);
    expect(dumpError(error)).not.toContain("SECRET");
  });

  it("has no cause and no own properties beyond code and issues", () => {
    const error = new EventBusError("bus_closed");

    expect("cause" in error).toBe(false);
    expect(Object.keys(error).sort()).toEqual(["code", "issues"]);
  });

  it("never shows a hostile run id in the message or inspect output", () => {
    const error = new EventBusError("run_closed", [HOSTILE_RUN_ID]);

    expect(error.message).not.toContain("SECRET");
    expect(dumpError(error)).not.toContain("SECRET");
  });
});
