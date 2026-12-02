import { describe, expect, it } from "vitest";
import type { ToolCall } from "@anton/domain";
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

describe("tool-calls scenario", () => {
  const search: ToolCall = {
    id: "call_a",
    name: "obsidian.search",
    arguments: { query: "plan b" },
  };
  const clock: ToolCall = { id: "call_b", name: "clock.now", arguments: {} };
  const longer: ToolCall = {
    id: "call_c",
    name: "files.read",
    arguments: { path: "notes/a-rather-long-path.md", lines: [1, 2, 3] },
  };
  const reply = wireReplyFor({
    kind: "tool-calls",
    toolCalls: [search, clock, longer],
    usage: USAGE,
  });
  const { complete, stream } = halvesOf(reply);

  it("answers generate in the captured shape with encoded names and no cost header", () => {
    if (complete.kind !== "respond") {
      throw new Error("expected a respond reply");
    }
    const body = complete.json as {
      choices: Array<{
        finish_reason: string;
        message: { content: string; tool_calls: Array<Record<string, unknown>> };
      }>;
      usage: Record<string, number>;
    };
    const message = body.choices[0]?.message;

    expect(body.choices[0]?.finish_reason).toBe("tool_calls");
    expect(message?.content).toBe("");
    expect(message?.tool_calls).toEqual([
      {
        index: 0,
        id: "call_a",
        type: "function",
        function: { name: "obsidian__search", arguments: '{"query":"plan b"}' },
      },
      {
        index: 1,
        id: "call_b",
        type: "function",
        function: { name: "clock__now", arguments: "{}" },
      },
      expect.objectContaining({ index: 2, id: "call_c" }),
    ]);
    expect(body.usage).toMatchObject({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
    expect(Object.keys(complete.headers ?? {})).not.toContain("x-litellm-response-cost");
  });

  const streamChunks = streamedEvents(stream)
    .filter((event) => event !== "data: [DONE]")
    .map((event) => parseDataLine(event) as { choices: Array<Record<string, unknown>> });
  const streamedCalls = streamChunks.flatMap(
    (chunk) =>
      (chunk.choices[0]?.["delta"] as { tool_calls?: Array<Record<string, unknown>> }).tool_calls ??
      [],
  );

  it("opens each call with its id, encoded name and empty arguments, before any fragment", () => {
    const openings = streamedCalls.slice(0, 3);

    expect(openings).toEqual([
      {
        index: 0,
        id: "call_a",
        type: "function",
        function: { name: "obsidian__search", arguments: "" },
      },
      { index: 1, id: "call_b", type: "function", function: { name: "clock__now", arguments: "" } },
      {
        index: 2,
        id: "call_c",
        type: "function",
        function: { name: "files__read", arguments: "" },
      },
    ]);
  });

  it("splits arguments into fragments that carry only the index, interleaved across calls", () => {
    const fragments = streamedCalls.slice(3);
    const fragmentsOf = (index: number) =>
      fragments.filter((fragment) => fragment["index"] === index);

    for (const fragment of fragments) {
      expect(Object.keys(fragment).sort()).toEqual(["function", "index"]);
    }
    expect(fragmentsOf(2).length).toBeGreaterThan(1);
    expect(fragmentsOf(0).map(argumentsOf).join("")).toBe('{"query":"plan b"}');
    expect(fragmentsOf(1).map(argumentsOf).join("")).toBe("{}");
    expect(JSON.parse(fragmentsOf(2).map(argumentsOf).join(""))).toEqual(longer.arguments);
    // Interleaved: the first fragment of the second call comes before the last of the first.
    expect(fragments.findIndex((fragment) => fragment["index"] === 2)).toBeLessThan(
      fragments.findLastIndex((fragment) => fragment["index"] === 0),
    );
  });

  it("ends with a tool_calls finish chunk and [DONE], and carries no usage", () => {
    const events = streamedEvents(stream);

    expect(events.at(-1)).toBe("data: [DONE]");
    expect(events.at(-2)).toContain('"finish_reason":"tool_calls"');
    expect(events.join("")).not.toContain('"usage"');
  });
});

function argumentsOf(fragment: Record<string, unknown>): string {
  return (fragment["function"] as { arguments: string }).arguments;
}
