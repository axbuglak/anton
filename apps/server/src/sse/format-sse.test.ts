import type { AntonEvent } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { SseFormatError, formatSseComment, formatSseEvent, formatSseRetry } from "./format-sse.js";

function deltaEvent(text: string): AntonEvent {
  return {
    type: "assistant.delta",
    version: 1,
    runId: "run_1",
    conversationId: "conv_1",
    seq: 7,
    timestamp: "2026-01-02T03:04:05.678Z",
    payload: { messageId: "msg_1", text },
  };
}

function dataLine(frame: string): string {
  return frame.split("\n").find((line) => line.startsWith("data: ")) ?? "";
}

describe("formatSseEvent", () => {
  it("writes id, event and data lines and ends with a blank line", () => {
    expect(formatSseEvent(deltaEvent("Hi"))).toBe(
      'id: 7\nevent: assistant.delta\ndata: {"type":"assistant.delta","version":1,"runId":"run_1","conversationId":"conv_1","seq":7,"timestamp":"2026-01-02T03:04:05.678Z","payload":{"messageId":"msg_1","text":"Hi"}}\n\n',
    );
  });

  it.each([
    ["a line feed", "a\nb", "a\\nb"],
    ["a carriage return", "a\rb", "a\\rb"],
    ["CRLF", "a\r\nb", "a\\r\\nb"],
    ["U+2028", "a\u2028b", "a\\u2028b"],
    ["U+2029", "a\u2029b", "a\\u2029b"],
  ])("escapes %s inside the JSON string", (_name, text, escaped) => {
    const frame = formatSseEvent(deltaEvent(text));

    expect(dataLine(frame)).toContain(`"text":"${escaped}"`);
    expect(frame.slice(0, -2)).not.toMatch(/[\r\u2028\u2029]|\n\n/);
    expect(frame.split("\n")).toHaveLength(5);
  });

  it("keeps text that looks like an SSE field inside the data string", () => {
    const frame = formatSseEvent(deltaEvent("x\ndata: forged\nevent: run.completed\nid: 99"));

    expect(frame.split("\n")).toHaveLength(5);
    expect(frame.split("\n").filter((line) => line.startsWith("event: "))).toEqual([
      "event: assistant.delta",
    ]);
    expect(frame.split("\n").filter((line) => line.startsWith("id: "))).toEqual(["id: 7"]);
    const data = JSON.parse(dataLine(frame).slice("data: ".length)) as AntonEvent;
    expect(data).toEqual(deltaEvent("x\ndata: forged\nevent: run.completed\nid: 99"));
  });

  it("round-trips U+2028 text through JSON.parse", () => {
    const data = JSON.parse(
      dataLine(formatSseEvent(deltaEvent("a\u2028b"))).slice(6),
    ) as AntonEvent;

    expect(data).toEqual(deltaEvent("a\u2028b"));
  });
});

describe("formatSseEvent defense in depth", () => {
  function forged(overrides: Record<string, unknown>): AntonEvent {
    return { ...deltaEvent("Hi"), ...overrides };
  }

  it.each([
    ["a newline", "assistant.delta\nevent: run.completed"],
    ["a carriage return", "assistant.delta\r"],
    ["an upper-case letter", "Assistant.delta"],
    ["an empty segment", "assistant..delta"],
    ["an empty type", ""],
  ])("rejects a type with %s, with a fixed message", (_name, type) => {
    const action = () => formatSseEvent(forged({ type }));

    expect(action).toThrow(SseFormatError);
    expect(action).toThrow("The event has an invalid type or seq.");
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "7"])("rejects seq %j", (seq) => {
    expect(() => formatSseEvent(forged({ seq }))).toThrow(SseFormatError);
  });
});

describe("formatSseComment", () => {
  it("writes a comment frame", () => {
    expect(formatSseComment("ping")).toBe(": ping\n\n");
  });

  it.each(["a\nb", "a\rb", "caf\u00e9", "<script>"])("rejects %j", (text) => {
    expect(() => formatSseComment(text)).toThrow(SseFormatError);
  });
});

describe("formatSseRetry", () => {
  it("writes a retry frame", () => {
    expect(formatSseRetry(3000)).toBe("retry: 3000\n\n");
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s", (value) => {
    expect(() => formatSseRetry(value)).toThrow(SseFormatError);
  });
});
