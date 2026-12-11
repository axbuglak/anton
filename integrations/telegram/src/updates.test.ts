import { describe, expect, it } from "vitest";
import { callbackUpdate, textUpdate } from "./testing/fake-bot-api.js";
import { authorize, parseUpdate, rawUpdateId, toInboundUpdate } from "./updates.js";

const allow = { userIds: new Set([4242]), chatIds: new Set([4242]) };

function message(update: Record<string, unknown>) {
  const parsed = parseUpdate(update);
  if (parsed?.kind !== "message") throw new Error("not a message");
  return parsed;
}

describe("parseUpdate", () => {
  it("keeps only the fields it reads", () => {
    const parsed = message(textUpdate(5, 4242, "hi", { photo: [{ file_id: "x" }], entities: [1] }));
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "chatId",
        "chatType",
        "date",
        "forwarded",
        "kind",
        "senderId",
        "stale",
        "text",
        "updateId",
      ].sort(),
    );
  });

  it("flags a forward and treats an unknown update kind as other", () => {
    expect(message(textUpdate(5, 4242, "hi", { forward_origin: { type: "user" } })).forwarded).toBe(
      true,
    );
    expect(parseUpdate({ update_id: 9, edited_message: {} })).toEqual({
      kind: "other",
      updateId: 9,
    });
  });

  it("returns undefined for malformed elements and never throws", () => {
    for (const bad of [
      null,
      1,
      "x",
      [],
      {},
      { update_id: "1" },
      { update_id: -1 },
      { update_id: 1.5 },
      { update_id: 2 ** 60 },
    ]) {
      expect(parseUpdate(bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(rawUpdateId({ update_id: 5 })).toBe(5);
    expect(rawUpdateId({ update_id: "5" })).toBeUndefined();
  });
});

describe("authorize", () => {
  it("accepts only the allowlisted user in an allowlisted private chat with the same id", () => {
    expect(authorize(message(textUpdate(1, 4242, "x")), allow)).toEqual({ ok: true });
  });

  it("refuses another user, another chat, a group even when listed, and a missing sender", () => {
    expect(authorize(message(textUpdate(1, 777, "x")), allow)).toMatchObject({
      ok: false,
      reason: "user_not_allowed",
    });
    expect(
      authorize(message(textUpdate(1, 4242, "x", {}, { id: 555, type: "private" })), allow),
    ).toMatchObject({ ok: false, reason: "chat_not_allowed" });
    const listedGroup = { userIds: new Set([4242]), chatIds: new Set([4242, -100123]) };
    for (const type of ["group", "supergroup", "channel"]) {
      expect(
        authorize(message(textUpdate(1, 4242, "x", {}, { id: -100123, type })), listedGroup),
        type,
      ).toMatchObject({ ok: false, reason: "chat_not_private" });
    }
    const noSender = message({
      ...textUpdate(1, 4242, "x"),
      message: { message_id: 1, chat: { id: 4242, type: "private" }, text: "x" },
    });
    expect(authorize(noSender, allow)).toMatchObject({ ok: false, reason: "sender_unknown" });
  });

  it("applies the same check to a callback query", () => {
    const own = parseUpdate(callbackUpdate(1, 4242, "a:x:y:12345678"));
    const other = parseUpdate(callbackUpdate(2, 777, "a:x:y:12345678"));
    if (own?.kind !== "callback" || other?.kind !== "callback") throw new Error("not callbacks");
    expect(authorize(own, allow)).toEqual({ ok: true });
    expect(authorize(other, allow)).toMatchObject({ ok: false, reason: "user_not_allowed" });
  });
});

describe("toInboundUpdate", () => {
  it("replaces an over-long text by a flag and never passes it on", () => {
    const long = message(textUpdate(1, 4242, "a".repeat(4097)));
    const inbound = toInboundUpdate(long);
    expect(inbound).toMatchObject({ kind: "message", tooLong: true });
    expect(JSON.stringify(inbound)).not.toContain("aaaa");
  });
});
