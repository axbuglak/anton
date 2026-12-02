import { CorruptRowError, MAX_MESSAGE_JSON_LENGTH, userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { mapMessageRow } from "./message-mapper.js";

const SECRET = "SECRET-content-marker";

const VALID_ROW = {
  id: "msg_01J0000000000000000000000B",
  conversation_id: "conv_01J0000000000000000000000A",
  sequence: 3,
  role: "user",
  content_json: JSON.stringify(userMessage("hello")),
  provider_metadata_json: null,
  status: "complete",
  created_at: "2026-03-04T05:06:07.089Z",
};

function catchError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectCorrupt(override: Record<string, unknown>, column: string): void {
  const error = catchError(() => mapMessageRow({ ...VALID_ROW, ...override }));
  expect(error).toBeInstanceOf(CorruptRowError);
  expect(error).toMatchObject({ code: "corrupt_row", rowId: VALID_ROW.id, column });
  expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET);
  expect((error as Error).stack).not.toContain(SECRET);
  expect((error as Error).message).not.toContain(SECRET);
  expect((error as Error).cause).toBeUndefined();
}

describe("mapMessageRow", () => {
  it("maps a valid row", () => {
    expect(mapMessageRow(VALID_ROW)).toEqual({
      id: VALID_ROW.id,
      conversationId: VALID_ROW.conversation_id,
      sequence: 3,
      message: userMessage("hello"),
      status: "complete",
      providerMetadata: null,
      createdAt: VALID_ROW.created_at,
    });
  });

  it("maps provider metadata", () => {
    const row = {
      ...VALID_ROW,
      provider_metadata_json: JSON.stringify({ finish: "stop", n: [1] }),
    };
    expect(mapMessageRow(row).providerMetadata).toEqual({ finish: "stop", n: [1] });
  });

  it("rejects a role column that disagrees with the content", () => {
    expectCorrupt({ role: "assistant", content_json: JSON.stringify(userMessage(SECRET)) }, "role");
  });

  it("rejects content that is not valid JSON", () => {
    expectCorrupt({ content_json: `{"role":"user", ${SECRET}` }, "content_json");
  });

  it("rejects content that does not match the message schema", () => {
    const content = JSON.stringify({
      role: "user",
      content: [{ type: "text", text: SECRET, extra: 1 }],
    });
    expectCorrupt({ content_json: content }, "content_json");
  });

  it("rejects content whose key name is the secret", () => {
    const content = JSON.stringify({ role: "system", content: "x", [SECRET]: 1 });
    expectCorrupt({ content_json: content }, "content_json");
  });

  it("rejects content whose role value is the secret", () => {
    expectCorrupt({ content_json: JSON.stringify({ role: SECRET, content: "x" }) }, "content_json");
  });

  it("rejects a role column whose value is the secret", () => {
    expectCorrupt({ role: SECRET }, "role");
  });

  it("rejects provider metadata with the secret as a nested key", () => {
    expectCorrupt({ provider_metadata_json: `{"a":[{"b":${SECRET}}]}` }, "provider_metadata_json");
  });

  it("rejects content nested far deeper than the cap without a RangeError", () => {
    const deep = `${"[".repeat(5000)}${"]".repeat(5000)}`;
    expectCorrupt({ content_json: `{"role":"system","content":${deep}}` }, "content_json");
  });

  it("rejects oversized content and metadata before parsing", () => {
    const huge = `{"k":"${"a".repeat(MAX_MESSAGE_JSON_LENGTH)}"}`;
    expectCorrupt({ content_json: huge }, "content_json");
    expectCorrupt({ provider_metadata_json: huge }, "provider_metadata_json");
  });

  it("rejects content of the wrong type", () => {
    expectCorrupt({ content_json: 5 }, "content_json");
  });

  it("rejects provider metadata that is not valid JSON", () => {
    expectCorrupt({ provider_metadata_json: `{${SECRET}` }, "provider_metadata_json");
  });

  it.each([
    ["an array", JSON.stringify([SECRET])],
    ["a string", JSON.stringify(SECRET)],
    ["a number", "7"],
  ])("rejects provider metadata that is %s", (_label, json) => {
    expectCorrupt({ provider_metadata_json: json }, "provider_metadata_json");
  });

  it("rejects a bad timestamp", () => {
    expectCorrupt({ created_at: `2026-03-04 ${SECRET}` }, "created_at");
  });

  it("rejects an unknown status", () => {
    expectCorrupt({ status: SECRET }, "status");
  });

  it.each([
    ["zero", 0],
    ["a fraction", 1.5],
    ["a bigint", 3n],
    ["text", "3"],
  ])("rejects a sequence that is %s", (_label, sequence) => {
    expectCorrupt({ sequence }, "sequence");
  });

  it("rejects a wrongly prefixed id", () => {
    const error = catchError(() => mapMessageRow({ ...VALID_ROW, id: `conv_x\n${SECRET}` }));
    expect(error).toBeInstanceOf(CorruptRowError);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET);
  });
});
