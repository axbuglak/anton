import { describe, expect, it } from "vitest";
import { parseLastEventId } from "./parse-last-event-id.js";

describe("parseLastEventId", () => {
  it("treats an absent header as nothing seen", () => {
    expect(parseLastEventId(undefined)).toEqual({ ok: true, afterSeq: 0 });
  });

  it.each([
    ["0", 0],
    ["1", 1],
    ["42", 42],
    ["007", 7],
    ["999999999999999", 999_999_999_999_999],
  ])("accepts %j", (header, afterSeq) => {
    expect(parseLastEventId(header)).toEqual({ ok: true, afterSeq });
  });

  it.each([
    ["empty", ""],
    ["a space", " "],
    ["padded", " 5"],
    ["trailing space", "5 "],
    ["negative", "-1"],
    ["plus sign", "+1"],
    ["decimal", "1.5"],
    ["hex", "0x10"],
    ["letters", "abc"],
    ["mixed", "12a"],
    ["a newline", "1\n"],
    ["16 digits", "1000000000000000"],
    ["huge", "9".repeat(40)],
    ["unicode digits", "١٢"],
  ])("rejects %s", (_name, header) => {
    expect(parseLastEventId(header)).toEqual({ ok: false });
  });

  it("rejects repeated headers", () => {
    expect(parseLastEventId(["1", "2"])).toEqual({ ok: false });
    expect(parseLastEventId(["1"])).toEqual({ ok: false });
  });
});
