import { describe, expect, it } from "vitest";
import { SendMessageError, type SendMessageErrorCode } from "./chat-errors.js";

const CODES: readonly SendMessageErrorCode[] = [
  "invalid_text",
  "conversation_not_found",
  "conversation_archived",
  "conversation_busy",
  "capacity_exceeded",
  "shutting_down",
];

function dumpError(error: Error): string {
  return JSON.stringify(error, Object.getOwnPropertyNames(error));
}

describe("SendMessageError", () => {
  it("has a distinct non-empty fixed message per code", () => {
    const messages = CODES.map((code) => new SendMessageError(code).message);

    expect(messages.every((message) => message.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(CODES.length);
  });

  it("carries the code and class name, with no cause and an enumerable-free name", () => {
    const error = new SendMessageError("conversation_busy");

    expect(error.code).toBe("conversation_busy");
    expect(error.name).toBe("SendMessageError");
    expect(error.cause).toBeUndefined();
    expect(Object.keys(error)).toEqual(["code"]);
    expect(error).toBeInstanceOf(Error);
  });

  it("accepts only a code, so no caller text can reach the message or a cause", () => {
    expect(SendMessageError.length).toBe(1);
    for (const code of CODES) {
      const dump = dumpError(new SendMessageError(code));

      expect(dump).not.toContain("cause");
      expect(Object.keys(JSON.parse(dump) as object).sort()).toEqual([
        "code",
        "message",
        "name",
        "stack",
      ]);
    }
  });
});
