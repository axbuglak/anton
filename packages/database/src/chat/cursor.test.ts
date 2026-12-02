import { RepositoryError } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  decodeConversationCursor,
  decodeMessageCursor,
  encodeConversationCursor,
  encodeMessageCursor,
} from "./cursor.js";

const POSITION = { updatedAt: "2026-03-04T05:06:07.089Z", id: "conv_01J0000000000000000000000A" };

function base64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function catchError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectInvalidCursor(action: () => unknown, hostileInput: string): void {
  const error = catchError(action);
  expect(error).toBeInstanceOf(RepositoryError);
  expect(error).toMatchObject({ code: "invalid_cursor", message: "The page cursor is not valid." });
  expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(hostileInput);
}

describe("conversation cursor", () => {
  it("round-trips a position", () => {
    expect(decodeConversationCursor(encodeConversationCursor(POSITION))).toEqual(POSITION);
  });

  it("is url-safe", () => {
    expect(encodeConversationCursor(POSITION)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ["garbage", "not a cursor!!"],
    ["empty", ""],
    ["not json", base64url("SECRET-plain-text")],
    ["json array", base64url("[1,2]")],
    ["missing id", base64url(JSON.stringify({ updatedAt: POSITION.updatedAt }))],
    ["extra key", base64url(JSON.stringify({ ...POSITION, extra: "SECRET" }))],
    [
      "wrong prefix",
      base64url(JSON.stringify({ ...POSITION, id: "msg_01J0000000000000000000000A" })),
    ],
    ["bare prefix", base64url(JSON.stringify({ ...POSITION, id: "conv_" }))],
    ["non-ISO date", base64url(JSON.stringify({ ...POSITION, updatedAt: "2026-03-04" }))],
    [
      "impossible date",
      base64url(JSON.stringify({ ...POSITION, updatedAt: "2026-02-31T00:00:00.000Z" })),
    ],
    ["numeric id", base64url(JSON.stringify({ ...POSITION, id: 7 }))],
    ["a message cursor", encodeMessageCursor(5)],
  ])("rejects %s", (_label, raw) => {
    expectInvalidCursor(() => decodeConversationCursor(raw), raw === "" ? "\u0000" : raw);
  });

  it("rejects an oversize string without echoing it", () => {
    const raw = "A".repeat(100_000);
    expectInvalidCursor(() => decodeConversationCursor(raw), raw);
  });

  it("rejects a tampered cursor", () => {
    const raw = encodeConversationCursor(POSITION);
    const tampered = `${raw.slice(0, 10)}${raw[10] === "A" ? "B" : "A"}${raw.slice(11)}`;
    expectInvalidCursor(() => decodeConversationCursor(tampered), tampered);
  });
});

describe("message cursor", () => {
  it("round-trips a sequence", () => {
    expect(decodeMessageCursor(encodeMessageCursor(42))).toBe(42);
  });

  it.each([
    ["zero", base64url(JSON.stringify({ sequence: 0 }))],
    ["negative", base64url(JSON.stringify({ sequence: -1 }))],
    ["fraction", base64url(JSON.stringify({ sequence: 1.5 }))],
    ["unsafe integer", base64url('{"sequence":9007199254740993}')],
    ["string", base64url(JSON.stringify({ sequence: "5" }))],
    ["extra key", base64url(JSON.stringify({ sequence: 5, extra: "SECRET" }))],
    ["garbage", "%%%"],
    ["a conversation cursor", encodeConversationCursor(POSITION)],
  ])("rejects %s", (_label, raw) => {
    expectInvalidCursor(() => decodeMessageCursor(raw), raw);
  });

  it("rejects an oversize string", () => {
    const raw = "A".repeat(100_000);
    expectInvalidCursor(() => decodeMessageCursor(raw), raw);
  });
});
