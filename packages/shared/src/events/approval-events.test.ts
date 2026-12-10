import { describe, expect, it } from "vitest";
import { eventOfType, withoutAssigned } from "./fixtures.js";
import { antonEventInputSchema, antonEventSchema } from "./schemas.js";
import { isTerminalEvent } from "./terminal.js";

// The approval events (P5-03, ADR-0039): ids, the server summary and the expiry only. Never
// arguments, a note text or a memory text, and neither ends a run.

function clone(type: "approval.required" | "approval.decided"): Record<string, unknown> {
  return JSON.parse(JSON.stringify(eventOfType(type))) as Record<string, unknown>;
}

function withPayload(
  type: "approval.required" | "approval.decided",
  change: (payload: Record<string, unknown>) => void,
): Record<string, unknown> {
  const event = clone(type);
  change(event["payload"] as Record<string, unknown>);
  return event;
}

const accepts = (value: unknown): boolean => antonEventSchema.safeParse(value).success;

describe("approval.required", () => {
  it("accepts the fixture and is not terminal", () => {
    expect(accepts(clone("approval.required"))).toBe(true);
    expect(isTerminalEvent(eventOfType("approval.required"))).toBe(false);
    expect(
      antonEventInputSchema.safeParse(withoutAssigned(eventOfType("approval.required"))).success,
    ).toBe(true);
  });

  it("carries exactly the documented keys, so arguments cannot ride along", () => {
    const payload = clone("approval.required")["payload"] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      ["approvalId", "callOrdinal", "expiresAt", "risk", "summary", "toolId"].sort(),
    );
    expect(accepts(withPayload("approval.required", (p) => (p["arguments"] = { a: 1 })))).toBe(
      false,
    );
    expect(accepts(withPayload("approval.required", (p) => (p["body"] = "note text")))).toBe(false);
  });

  it.each([
    [
      "an approval id of the wrong shape",
      (p: Record<string, unknown>) => (p["approvalId"] = "x_1"),
    ],
    ["a missing approval id", (p: Record<string, unknown>) => delete p["approvalId"]],
    ["a zero call ordinal", (p: Record<string, unknown>) => (p["callOrdinal"] = 0)],
    ["a tool id that cannot exist", (p: Record<string, unknown>) => (p["toolId"] = "Bad Tool")],
    ["a null tool id", (p: Record<string, unknown>) => (p["toolId"] = null)],
    ["an unknown risk", (p: Record<string, unknown>) => (p["risk"] = "extreme")],
    ["an empty summary", (p: Record<string, unknown>) => (p["summary"] = "")],
    [
      "a summary over 300 characters",
      (p: Record<string, unknown>) => (p["summary"] = "a".repeat(301)),
    ],
    [
      "a summary with a control character",
      (p: Record<string, unknown>) => (p["summary"] = "line\nbreak"),
    ],
    [
      "a summary with a bidi override",
      (p: Record<string, unknown>) => (p["summary"] = "text‮evil"),
    ],
    [
      "an expiry that is not a UTC ISO string",
      (p: Record<string, unknown>) => (p["expiresAt"] = "tomorrow"),
    ],
  ])("rejects %s", (_name, change) => {
    expect(accepts(withPayload("approval.required", change))).toBe(false);
  });
});

describe("approval.decided", () => {
  it("accepts the fixture and is not terminal", () => {
    expect(accepts(clone("approval.decided"))).toBe(true);
    expect(isTerminalEvent(eventOfType("approval.decided"))).toBe(false);
  });

  it.each(["approved", "rejected", "expired", "revoked"])("accepts the status %s", (status) => {
    expect(accepts(withPayload("approval.decided", (p) => (p["status"] = status)))).toBe(true);
  });

  it.each(["pending", "consumed", "APPROVED", "", 1, null])("rejects the status %j", (status) => {
    expect(accepts(withPayload("approval.decided", (p) => (p["status"] = status)))).toBe(false);
  });

  it("rejects extra keys and a missing approval id", () => {
    expect(accepts(withPayload("approval.decided", (p) => (p["actor"] = "user")))).toBe(false);
    expect(accepts(withPayload("approval.decided", (p) => delete p["approvalId"]))).toBe(false);
  });
});
