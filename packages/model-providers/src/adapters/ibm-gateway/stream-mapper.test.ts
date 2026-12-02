import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { MalformedResponseError } from "../../contracts/index.js";
import type { ModelStreamEvent } from "../../contracts/index.js";
import { createStreamMapper } from "./stream-mapper.js";
import { MAX_TOKEN_COUNT } from "./wire-schema.js";

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "openai-stream.sse");
const DATA_PREFIX = "data: ";
const CANARY = "CANARY-secret-8f3a";

/** Minimal SSE reading for the test only: messages are separated by blank lines. */
function fixtureDataPayloads(): string[] {
  return readFileSync(FIXTURE_PATH, "utf8")
    .split("\n\n")
    .map((message) => message.trim())
    .filter((message) => message.startsWith(DATA_PREFIX))
    .map((message) => message.slice(DATA_PREFIX.length));
}

function acceptAll(payloads: readonly string[]): ModelStreamEvent[] {
  const mapper = createStreamMapper();
  return payloads.flatMap((payload) => mapper.accept(payload));
}

function chunk(choice: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ choices: [choice], ...extra });
}

const textChunk = (text: string): string => chunk({ delta: { content: text } });
const finishChunk = (reason: unknown): string => chunk({ finish_reason: reason, delta: {} });

describe("createStreamMapper on the P1-03 fixture", () => {
  it("emits the text deltas, then done with the finish reason, and no usage", () => {
    const events = acceptAll(fixtureDataPayloads());

    const text = events.flatMap((event) => (event.type === "text-delta" ? [event.text] : []));
    expect(text.join("")).toBe("pong");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
    expect(events.some((event) => event.type === "usage")).toBe(false);
  });
});

describe("createStreamMapper chunk handling", () => {
  it("skips empty and missing content, and empty choices", () => {
    const mapper = createStreamMapper();

    expect(mapper.accept(textChunk(""))).toEqual([]);
    expect(mapper.accept(chunk({ delta: {} }))).toEqual([]);
    expect(mapper.accept(chunk({ delta: { content: null } }))).toEqual([]);
    expect(mapper.accept(JSON.stringify({ choices: [] }))).toEqual([]);
  });

  it("ignores unknown fields and an empty tool_calls list", () => {
    const mapper = createStreamMapper();

    const events = mapper.accept(
      chunk({ delta: { content: "hi", tool_calls: [], extra: 1 } }, { id: "x", other: true }),
    );

    expect(events).toEqual([{ type: "text-delta", text: "hi" }]);
  });

  it("maps length as a finish reason", () => {
    const events = acceptAll([textChunk("a"), finishChunk("length"), "[DONE]"]);

    expect(events.at(-1)).toEqual({ type: "done", finishReason: "length" });
  });

  it("treats [DONE] with surrounding whitespace as the end marker", () => {
    const events = acceptAll([finishChunk("stop"), " [DONE]\n"]);

    expect(events).toEqual([{ type: "done", finishReason: "stop" }]);
  });
});

describe("createStreamMapper usage", () => {
  // Synthetic: the observed stream has no usage chunk (ADR-0007), but a gateway may add one.
  it("emits usage before done when a usage chunk follows the finish chunk", () => {
    const usageChunk = JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    });
    const mapper = createStreamMapper();

    const events = [textChunk("a"), finishChunk("stop"), usageChunk, "[DONE]"].flatMap((payload) =>
      mapper.accept(payload),
    );

    expect(events).toEqual([
      { type: "text-delta", text: "a" },
      { type: "usage", usage: { inputTokens: 7, outputTokens: 3 } },
      { type: "done", finishReason: "stop" },
    ]);
  });

  it("emits usage before done when usage rides on the finish chunk", () => {
    const events = acceptAll([
      chunk(
        { finish_reason: "stop", delta: {} },
        { usage: { prompt_tokens: 1, completion_tokens: 2 } },
      ),
      "[DONE]",
    ]);

    expect(events.map((event) => event.type)).toEqual(["usage", "done"]);
  });
});

describe("createStreamMapper after done", () => {
  it("ignores further payloads, including malformed ones", () => {
    const mapper = createStreamMapper();
    mapper.accept(finishChunk("stop"));
    mapper.accept("[DONE]");

    expect(mapper.done).toBe(true);
    expect(mapper.accept(textChunk("late"))).toEqual([]);
    expect(mapper.accept("not json")).toEqual([]);
    expect(mapper.accept("[DONE]")).toEqual([]);
  });
});

describe("createStreamMapper finish", () => {
  it("throws when the stream ended before [DONE]", () => {
    const mapper = createStreamMapper();
    mapper.accept(textChunk("a"));

    expect(() => {
      mapper.finish();
    }).toThrow(MalformedResponseError);
    expect(mapper.done).toBe(false);
  });

  it("does not throw after [DONE]", () => {
    const mapper = createStreamMapper();
    mapper.accept(finishChunk("stop"));
    mapper.accept("[DONE]");

    expect(() => {
      mapper.finish();
    }).not.toThrow();
  });
});

describe("createStreamMapper malformed input", () => {
  const cases: readonly { name: string; payloads: readonly string[] }[] = [
    { name: "invalid JSON", payloads: ["{not json"] },
    { name: "a JSON scalar", payloads: ["42"] },
    { name: "a missing choices field", payloads: ["{}"] },
    { name: "choices that is not an array", payloads: ['{"choices":"x"}'] },
    { name: "a choice without a delta", payloads: ['{"choices":[{}]}'] },
    { name: "non-string content", payloads: [chunk({ delta: { content: 5 } })] },
    {
      name: "negative usage tokens",
      payloads: [
        JSON.stringify({ choices: [], usage: { prompt_tokens: -1, completion_tokens: 0 } }),
      ],
    },
    {
      name: "prompt tokens above the bound",
      payloads: [
        JSON.stringify({
          choices: [],
          usage: { prompt_tokens: MAX_TOKEN_COUNT + 1, completion_tokens: 0 },
        }),
      ],
    },
    {
      name: "completion tokens at the safe integer limit",
      payloads: [
        JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 0, completion_tokens: Number.MAX_SAFE_INTEGER },
        }),
      ],
    },
    {
      name: "a tool_calls delta",
      payloads: [chunk({ delta: { tool_calls: [{ index: 0, function: { name: "f" } }] } })],
    },
    { name: "an unknown finish reason", payloads: [finishChunk("content_filter")] },
    { name: "the tool_calls finish reason", payloads: [finishChunk("tool_calls")] },
    { name: "finish reason constructor", payloads: [finishChunk("constructor")] },
    { name: "finish reason __proto__", payloads: [finishChunk("__proto__")] },
    { name: "[DONE] without any chunk", payloads: ["[DONE]"] },
    { name: "[DONE] without a finish reason", payloads: [textChunk("a"), "[DONE]"] },
  ];

  it.each(cases)("throws MalformedResponseError for $name", ({ payloads }) => {
    const mapper = createStreamMapper();

    expect(() => {
      for (const payload of payloads) {
        mapper.accept(payload);
      }
    }).toThrow(MalformedResponseError);
  });

  it.each([
    { name: "bad JSON", payload: `{"x": "${CANARY}` },
    { name: "a schema violation", payload: `{"choices":[{"delta":{"content":["${CANARY}"]}}]}` },
    {
      name: "an unknown finish reason",
      payload: chunk({ finish_reason: CANARY, delta: {} }),
    },
    {
      name: "a tool call",
      payload: chunk({ delta: { tool_calls: [{ function: { arguments: CANARY } }] } }),
    },
    { name: "a bad usage value", payload: `{"choices":[],"usage":{"prompt_tokens":"${CANARY}"}}` },
  ])("never leaks chunk content for $name", ({ payload }) => {
    const mapper = createStreamMapper();
    let thrown: unknown;

    try {
      mapper.accept(payload);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(MalformedResponseError);
    const error = thrown as MalformedResponseError;
    expect(error.message).not.toContain(CANARY);
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain(CANARY);
  });
});

describe("createStreamMapper validation message cap", () => {
  it("keeps the error small for a huge line with a vast number of issues", () => {
    const mapper = createStreamMapper();
    const choices = Array.from({ length: 300_000 }, () => 1);

    let thrown: unknown;
    try {
      mapper.accept(JSON.stringify({ choices }));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(MalformedResponseError);
    expect((thrown as Error).message.length).toBeLessThan(300);
  });

  it("accepts usage at the bound", () => {
    const mapper = createStreamMapper();

    const events = [
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: MAX_TOKEN_COUNT, completion_tokens: 0 },
      }),
      finishChunk("stop"),
      "[DONE]",
    ].flatMap((payload) => mapper.accept(payload));

    expect(events[0]).toEqual({
      type: "usage",
      usage: { inputTokens: MAX_TOKEN_COUNT, outputTokens: 0 },
    });
  });
});
