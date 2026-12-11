import { describe, expect, it } from "vitest";
import { CorruptRowError, RepositoryError, type RepositoryErrorCode } from "./repository-errors.js";

const CODES: readonly RepositoryErrorCode[] = [
  "conversation_not_found",
  "message_not_found",
  "invalid_cursor",
  "invalid_page_limit",
  "invalid_title",
  "message_too_large",
  "invalid_message",
  "invalid_status",
  "invalid_status_transition",
  "role_changed",
  "run_not_found",
  "invalid_run",
  "illegal_run_transition",
  "run_already_active",
  "tool_execution_not_found",
  "invalid_tool_execution",
  "duplicate_tool_execution",
  "invalid_mcp_pin",
  "invalid_integration_setting",
  "invalid_sync_cursor",
  "corrupt_row",
];

// Domain has no Node types, so this stands in for util.inspect: message, stack and every own property.
function dumpError(error: Error): string {
  return JSON.stringify(error, Object.getOwnPropertyNames(error));
}

const HOSTILE_TEXT = "SECRET note body\nwith newline";

describe("RepositoryError", () => {
  it("has a distinct non-empty fixed message per code", () => {
    const messages = CODES.map((code) => new RepositoryError(code).message);

    expect(messages.every((message) => message.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(CODES.length);
  });

  it("carries the code and its class name", () => {
    const error = new RepositoryError("invalid_cursor");

    expect(error.code).toBe("invalid_cursor");
    expect(error.name).toBe("RepositoryError");
    expect(error).toBeInstanceOf(Error);
  });

  it("appends a well-formed id to the message", () => {
    const error = new RepositoryError("conversation_not_found", "conv_01ABC");

    expect(error.message).toBe("Conversation not found. (conv_01ABC)");
  });

  it("drops an id that is not a prefixed identifier", () => {
    const error = new RepositoryError("message_not_found", HOSTILE_TEXT);

    expect(error.message).toBe(new RepositoryError("message_not_found").message);
    expect(dumpError(error)).not.toContain("SECRET");
  });

  it("has no own enumerable properties beyond the code", () => {
    expect(Object.keys(new RepositoryError("role_changed"))).toEqual(["code"]);
  });
});

describe("CorruptRowError", () => {
  it("is a RepositoryError with the corrupt_row code", () => {
    const error = new CorruptRowError("msg_01ABC", "content_json");

    expect(error).toBeInstanceOf(RepositoryError);
    expect(error.code).toBe("corrupt_row");
    expect(error.name).toBe("CorruptRowError");
    expect(error.rowId).toBe("msg_01ABC");
    expect(error.column).toBe("content_json");
  });

  it("has no cause and no extra own properties", () => {
    const error = new CorruptRowError("msg_01ABC", "content_json");

    expect("cause" in error).toBe(false);
    expect(Object.keys(error).sort()).toEqual(["code", "column", "rowId"]);
  });

  it("never shows hostile text in the message, rowId or inspect output", () => {
    const error = new CorruptRowError(HOSTILE_TEXT, "content_json");

    expect(error.message).not.toContain("SECRET");
    expect(error.rowId).toBe("unknown");
    expect(dumpError(error)).not.toContain("SECRET");
  });
});
