import { describe, expect, it } from "vitest";
import { wireReplyFor } from "./scenario-replies.js";
import type { MockReply } from "./mock-gateway-server.js";

const TEXT = "The answer is 42. Ünïcode ✓";
const USAGE = { inputTokens: 7, outputTokens: 3 };

function halvesOf(reply: MockReply): { complete: MockReply; stream: MockReply } {
  if (reply.kind !== "by-mode") {
    throw new Error(`expected a by-mode reply, got ${reply.kind}`);
  }
  return reply;
}

function streamedEvents(reply: MockReply): string[] {
  if (reply.kind !== "stream") {
    throw new Error(`expected a stream reply, got ${reply.kind}`);
  }
  const text = reply.steps.map((step) => ("write" in step ? String(step.write) : "")).join("");
  return text.split("\n\n").filter((event) => event !== "");
}

function parseDataLine(event: string): unknown {
  return JSON.parse(event.slice("data: ".length));
}

function deltaTexts(events: string[]): string[] {
  return events
    .filter((event) => event !== "data: [DONE]")
    .map((event) => JSON.parse(event.slice("data: ".length)) as Record<string, unknown>)
    .flatMap(
      (chunk) =>
        (chunk["choices"] as Array<{ delta: { content?: string } }>)[0]?.delta.content ?? [],
    );
}

describe("text scenario", () => {
  const { complete, stream } = halvesOf(wireReplyFor({ kind: "text", text: TEXT, usage: USAGE }));

  it("streams the same text the generate reply carries, in several chunks", () => {
    const texts = deltaTexts(streamedEvents(stream));

    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join("")).toBe(TEXT);
    expect(complete).toMatchObject({
      kind: "respond",
      json: { choices: [{ message: { content: TEXT } }] },
    });
  });

  it("ends with a finish chunk and [DONE], and carries no usage", () => {
    const events = streamedEvents(stream);

    expect(events.at(-1)).toBe("data: [DONE]");
    expect(events.at(-2)).toContain('"finish_reason":"stop"');
    expect(events.join("")).not.toContain('"usage"');
  });
});

describe("malformed scenario", () => {
  const { complete, stream } = halvesOf(wireReplyFor({ kind: "malformed" }));

  it("keeps the garbage 200 for generate", () => {
    expect(complete).toMatchObject({ kind: "respond", status: 200, text: "{ this is not json" });
  });

  it("streams one valid delta and then a cut JSON line, without [DONE]", () => {
    const events = streamedEvents(stream);

    expect(events).toHaveLength(2);
    expect(() => parseDataLine(events[0] ?? "")).not.toThrow();
    expect(() => parseDataLine(events[1] ?? "")).toThrow();
  });
});

describe("stall scenario", () => {
  it("never answers generate, and stalls a stream after its headers", () => {
    const { complete, stream } = halvesOf(wireReplyFor({ kind: "stall" }));

    expect(complete).toEqual({ kind: "stall" });
    expect(stream).toEqual({ kind: "stream", steps: [{ stall: true }] });
  });
});

describe("status scenarios", () => {
  it("serve both modes with the same status reply", () => {
    expect(wireReplyFor({ kind: "auth-failure", upstreamBody: "x" })).toMatchObject({
      status: 401,
    });
    expect(
      wireReplyFor({ kind: "rate-limit", retryAfterMs: 2000, upstreamBody: "x" }),
    ).toMatchObject({ status: 429 });
  });
});
