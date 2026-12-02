import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { MalformedResponseError } from "../../contracts/index.js";
import type { ModelStreamEvent } from "../../contracts/index.js";
import { createStreamMapper } from "./stream-mapper.js";
import {
  MAX_TOOL_ARGUMENT_CHARS,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_TOTAL_TOOL_ARGUMENT_CHARS,
} from "./tool-arguments.js";
import { createToolNameTable } from "./tool-name-mapper.js";
import { MAX_TOKEN_COUNT } from "./wire-schema.js";

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "openai-stream.sse");
const DATA_PREFIX = "data: ";
const CANARY = "CANARY-secret-8f3a";
const noTools = createToolNameTable({ messages: [] });

/** Minimal SSE reading for the test only: messages are separated by blank lines. */
function fixtureDataPayloads(): string[] {
  return readFileSync(FIXTURE_PATH, "utf8")
    .split("\n\n")
    .map((message) => message.trim())
    .filter((message) => message.startsWith(DATA_PREFIX))
    .map((message) => message.slice(DATA_PREFIX.length));
}

function acceptAll(payloads: readonly string[]): ModelStreamEvent[] {
  const mapper = createStreamMapper(noTools);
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
    const mapper = createStreamMapper(noTools);

    expect(mapper.accept(textChunk(""))).toEqual([]);
    expect(mapper.accept(chunk({ delta: {} }))).toEqual([]);
    expect(mapper.accept(chunk({ delta: { content: null } }))).toEqual([]);
    expect(mapper.accept(JSON.stringify({ choices: [] }))).toEqual([]);
  });

  it("ignores unknown fields and an empty tool_calls list", () => {
    const mapper = createStreamMapper(noTools);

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
    const mapper = createStreamMapper(noTools);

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
    const mapper = createStreamMapper(noTools);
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
    const mapper = createStreamMapper(noTools);
    mapper.accept(textChunk("a"));

    expect(() => {
      mapper.finish();
    }).toThrow(MalformedResponseError);
    expect(mapper.done).toBe(false);
  });

  it("does not throw after [DONE]", () => {
    const mapper = createStreamMapper(noTools);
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
      name: "a tool_calls delta when no tools were offered",
      payloads: [
        chunk({ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "f" } }] } }),
      ],
    },
    { name: "an unknown finish reason", payloads: [finishChunk("content_filter")] },
    { name: "the tool_calls finish reason with no calls", payloads: [finishChunk("tool_calls")] },
    { name: "finish reason constructor", payloads: [finishChunk("constructor")] },
    { name: "finish reason __proto__", payloads: [finishChunk("__proto__")] },
    { name: "[DONE] without any chunk", payloads: ["[DONE]"] },
    { name: "[DONE] without a finish reason", payloads: [textChunk("a"), "[DONE]"] },
  ];

  it.each(cases)("throws MalformedResponseError for $name", ({ payloads }) => {
    const mapper = createStreamMapper(noTools);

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
      name: "a tool call without an index",
      payload: chunk({ delta: { tool_calls: [{ function: { arguments: CANARY } }] } }),
    },
    { name: "a bad usage value", payload: `{"choices":[],"usage":{"prompt_tokens":"${CANARY}"}}` },
  ])("never leaks chunk content for $name", ({ payload }) => {
    const mapper = createStreamMapper(noTools);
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
    const mapper = createStreamMapper(noTools);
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
    const mapper = createStreamMapper(noTools);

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

// Everything below is SYNTHETIC: ADR-0007 has no streamed tool-call sample, so these chunks follow
// the OpenAI convention the adapter assumes and are not captures of the real gateway.
const toolTable = createToolNameTable({
  messages: [],
  tools: [
    { name: "obsidian.search", description: "d", inputSchema: {} },
    { name: "web.search", description: "d", inputSchema: {} },
  ],
});

interface Fragment {
  index: number;
  id?: string | null;
  name?: string | null;
  args?: string | null;
}

function fragment({ index, id, name, args }: Fragment): Record<string, unknown> {
  const call: Record<string, unknown> = { index };
  if (id !== undefined) {
    call["id"] = id;
    call["type"] = "function";
  }
  const fn: Record<string, unknown> = {};
  if (name !== undefined) {
    fn["name"] = name;
  }
  if (args !== undefined) {
    fn["arguments"] = args;
  }
  if (Object.keys(fn).length > 0) {
    call["function"] = fn;
  }
  return call;
}

/** One chunk carrying the given fragments; content is null, as while a call streams. */
const toolChunk = (...fragments: Fragment[]): string =>
  chunk({ delta: { content: null, tool_calls: fragments.map(fragment) } });

function runWithTools(payloads: readonly string[]): ModelStreamEvent[] {
  const mapper = createStreamMapper(toolTable);
  return payloads.flatMap((payload) => mapper.accept(payload));
}

function captureFailure(payloads: readonly string[], table = toolTable): Error {
  const mapper = createStreamMapper(table);
  try {
    for (const payload of payloads) {
      mapper.accept(payload);
    }
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the stream to throw");
}

function expectMalformed(payloads: readonly string[], table = toolTable): void {
  const failure = captureFailure(payloads, table);
  expect(failure).toBeInstanceOf(MalformedResponseError);
  expect(failure.message).not.toContain(CANARY);
  expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(CANARY);
}

const callStream = (...toolChunks: string[]): string[] => [
  ...toolChunks,
  finishChunk("tool_calls"),
  "[DONE]",
];

describe("createStreamMapper tool calls", () => {
  it("joins arguments split in three fragments into one complete call", () => {
    const events = runWithTools(
      callStream(
        toolChunk({ index: 0, id: "call_1", name: "obsidian__search", args: "" }),
        toolChunk({ index: 0, args: '{"query":' }),
        toolChunk({ index: 0, args: '"ca' }),
        toolChunk({ index: 0, args: 'ts"}' }),
      ),
    );

    expect(events).toEqual([
      {
        type: "tool-call-delta",
        toolCallId: "call_1",
        name: "obsidian.search",
        argumentsDelta: '{"query":',
      },
      {
        type: "tool-call-delta",
        toolCallId: "call_1",
        name: "obsidian.search",
        argumentsDelta: '"ca',
      },
      {
        type: "tool-call-delta",
        toolCallId: "call_1",
        name: "obsidian.search",
        argumentsDelta: 'ts"}',
      },
      {
        type: "tool-call-complete",
        toolCall: { id: "call_1", name: "obsidian.search", arguments: { query: "cats" } },
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
  });

  const interleaved = callStream(
    toolChunk({ index: 0, id: "call_a", name: "obsidian__search", args: "" }),
    toolChunk({ index: 1, id: "call_b", name: "web__search", args: "" }),
    toolChunk({ index: 1, args: '{"q":' }),
    toolChunk({ index: 0, args: '{"query":"x"}' }),
    toolChunk({ index: 1, args: '"y"}' }),
  );

  it("keeps parallel interleaved calls apart and completes them in index order", () => {
    const events = runWithTools(interleaved);

    const completes = events.filter((event) => event.type === "tool-call-complete");
    expect(completes.map((event) => event.toolCall)).toEqual([
      { id: "call_a", name: "obsidian.search", arguments: { query: "x" } },
      { id: "call_b", name: "web.search", arguments: { q: "y" } },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("completes in index order even when a higher index arrived first", () => {
    const events = runWithTools(
      callStream(
        toolChunk({ index: 1, id: "call_b", name: "web__search", args: "{}" }),
        toolChunk({ index: 0, id: "call_a", name: "obsidian__search", args: "{}" }),
      ),
    );

    const ids = events.flatMap((event) =>
      event.type === "tool-call-complete" ? [event.toolCall.id] : [],
    );
    expect(ids).toEqual(["call_a", "call_b"]);
  });

  it("handles several calls in a single chunk", () => {
    const events = runWithTools(
      callStream(
        toolChunk(
          { index: 0, id: "call_a", name: "obsidian__search", args: "{}" },
          { index: 1, id: "call_b", name: "web__search", args: '{"q":"z"}' },
        ),
      ),
    );

    expect(events.map((event) => event.type)).toEqual([
      "tool-call-delta",
      "tool-call-delta",
      "tool-call-complete",
      "tool-call-complete",
      "done",
    ]);
  });

  it("tolerates the id and name repeated on every chunk and null fields", () => {
    const events = runWithTools(
      callStream(
        toolChunk({ index: 0, id: "call_1", name: "obsidian__search", args: null }),
        toolChunk({ index: 0, id: "call_1", name: "obsidian__search", args: '{"a"' }),
        toolChunk({ index: 0, id: null, name: null, args: ":1}" }),
      ),
    );

    expect(events.filter((event) => event.type === "tool-call-delta")).toHaveLength(2);
    expect(events.at(-2)).toEqual({
      type: "tool-call-complete",
      toolCall: { id: "call_1", name: "obsidian.search", arguments: { a: 1 } },
    });
  });

  it("treats a call that never streamed arguments as having no arguments", () => {
    const events = runWithTools(
      callStream(toolChunk({ index: 0, id: "call_1", name: "web__search", args: "" })),
    );

    expect(events.map((event) => event.type)).toEqual(["tool-call-complete", "done"]);
    expect(events[0]).toEqual({
      type: "tool-call-complete",
      toolCall: { id: "call_1", name: "web.search", arguments: {} },
    });
  });

  it("surfaces an unknown wire name as it came, for the runtime to reject", () => {
    const events = runWithTools(
      callStream(toolChunk({ index: 0, id: "call_1", name: "mystery__tool", args: "{}" })),
    );

    expect(events[0]).toMatchObject({ type: "tool-call-delta", name: "mystery__tool" });
    expect(events[1]).toMatchObject({ toolCall: { name: "mystery__tool" } });
  });

  it("passes text through before and with tool calls", () => {
    const events = runWithTools(
      callStream(
        textChunk("Looking. "),
        chunk({
          delta: {
            content: "now",
            tool_calls: [fragment({ index: 0, id: "c", name: "web__search", args: "{}" })],
          },
        }),
      ),
    );

    expect(events.map((event) => event.type)).toEqual([
      "text-delta",
      "text-delta",
      "tool-call-delta",
      "tool-call-complete",
      "done",
    ]);
  });

  it("emits usage after the tool calls and before done when usage follows the finish chunk", () => {
    const usageChunk = JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    });
    const events = runWithTools([
      toolChunk({ index: 0, id: "c", name: "web__search", args: "{}" }),
      finishChunk("tool_calls"),
      usageChunk,
      "[DONE]",
    ]);

    expect(events.map((event) => event.type)).toEqual([
      "tool-call-delta",
      "tool-call-complete",
      "usage",
      "done",
    ]);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("completes the calls when the finish reason rides on the last fragment chunk", () => {
    const events = runWithTools([
      chunk({
        finish_reason: "tool_calls",
        delta: { tool_calls: [fragment({ index: 0, id: "c", name: "web__search", args: "{}" })] },
      }),
      "[DONE]",
    ]);

    expect(events.map((event) => event.type)).toEqual([
      "tool-call-delta",
      "tool-call-complete",
      "done",
    ]);
  });

  it("ignores events after done", () => {
    const mapper = createStreamMapper(toolTable);
    for (const payload of callStream(
      toolChunk({ index: 0, id: "c", name: "web__search", args: "{}" }),
    )) {
      mapper.accept(payload);
    }

    expect(mapper.accept(toolChunk({ index: 5, id: "late", name: "web__search" }))).toEqual([]);
  });

  it("throws on finish() when [DONE] never arrived", () => {
    const mapper = createStreamMapper(toolTable);
    mapper.accept(toolChunk({ index: 0, id: "c", name: "web__search", args: "{}" }));
    mapper.accept(finishChunk("tool_calls"));

    expect(() => {
      mapper.finish();
    }).toThrow(MalformedResponseError);
  });

  it("yields identical events however the fragments are split across chunks", () => {
    const fragments: Fragment[] = [
      { index: 0, id: "call_a", name: "obsidian__search", args: "" },
      { index: 1, id: "call_b", name: "web__search", args: "" },
      { index: 1, args: '{"q":' },
      { index: 0, args: '{"query":"x"}' },
      { index: 1, args: '"y"}' },
    ];
    const expected = runWithTools(callStream(toolChunk(...fragments)));
    // Delta granularity follows the fragments, so compare the completes and the terminal event.
    const outcome = (events: ModelStreamEvent[]): ModelStreamEvent[] =>
      events.filter((event) => event.type !== "tool-call-delta");

    for (let boundary = 0; boundary <= fragments.length; boundary += 1) {
      const split = [
        toolChunk(...fragments.slice(0, boundary)),
        toolChunk(...fragments.slice(boundary)),
      ];
      expect(outcome(runWithTools(callStream(...split)))).toEqual(outcome(expected));
    }
    const everyFragmentOwnChunk = fragments.map((one) => toolChunk(one));
    expect(outcome(runWithTools(callStream(...everyFragmentOwnChunk)))).toEqual(outcome(expected));
  });
});

describe("createStreamMapper malformed tool calls", () => {
  const start = (index: number, id: string, name = "web__search"): string =>
    toolChunk({ index, id, name, args: "" });

  const cases: readonly { name: string; payloads: readonly string[] }[] = [
    {
      name: "invalid JSON arguments",
      payloads: callStream(toolChunk({ index: 0, id: "c", name: "web__search", args: "{oops" })),
    },
    {
      name: "non-object arguments",
      payloads: callStream(toolChunk({ index: 0, id: "c", name: "web__search", args: "[1]" })),
    },
    {
      name: "a stop finish with calls",
      payloads: [start(0, "c"), finishChunk("stop")],
    },
    {
      name: "a length finish with calls",
      payloads: [start(0, "c"), finishChunk("length")],
    },
    { name: "a tool_calls finish with zero calls", payloads: [finishChunk("tool_calls")] },
    {
      name: "a different id repeated on an index",
      payloads: [start(0, "c1"), toolChunk({ index: 0, id: "c2", args: "{}" })],
    },
    { name: "the same id on two indexes", payloads: [start(0, "c1"), start(1, "c1")] },
    { name: "an unknown index without an id", payloads: [toolChunk({ index: 3, args: "{}" })] },
    {
      name: "an index that starts without a name",
      payloads: [toolChunk({ index: 0, id: "c", args: "{}" })],
    },
    {
      name: "a name changed mid-stream",
      payloads: [start(0, "c1"), toolChunk({ index: 0, name: "obsidian__search" })],
    },
    {
      name: "an oversized id",
      payloads: [start(0, "x".repeat(10_000))],
    },
    {
      name: "an oversized name",
      payloads: [start(0, "c", "n".repeat(10_000))],
    },
    {
      name: "more calls than allowed",
      payloads: Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 1 }, (_, index) =>
        start(index, `call_${String(index)}`),
      ),
    },
    {
      name: "arguments over the cap across fragments",
      payloads: [
        start(0, "c"),
        toolChunk({ index: 0, args: "a".repeat(MAX_TOOL_ARGUMENT_CHARS) }),
        toolChunk({ index: 0, args: "b" }),
      ],
    },
    {
      name: "a schema violation: index missing",
      payloads: [
        chunk({ delta: { tool_calls: [{ id: "c", function: { name: "web__search" } }] } }),
      ],
    },
    {
      name: "a schema violation: negative index",
      payloads: [chunk({ delta: { tool_calls: [{ index: -1, id: "c" }] } })],
    },
    {
      name: "a schema violation: string index",
      payloads: [chunk({ delta: { tool_calls: [{ index: "0", id: "c" }] } })],
    },
    {
      name: "a schema violation: fractional index",
      payloads: [chunk({ delta: { tool_calls: [{ index: 0.5, id: "c" }] } })],
    },
    {
      name: "[DONE] with unfinished calls and no finish reason",
      payloads: [start(0, "c"), "[DONE]"],
    },
  ];

  it.each(cases)("throws MalformedResponseError for $name", ({ payloads }) => {
    expectMalformed(payloads);
  });

  it("accepts exactly the maximum number of calls and exactly the argument cap", () => {
    const filler = `{"k":"${"a".repeat(MAX_TOOL_ARGUMENT_CHARS - 8)}"}`;
    expect(filler).toHaveLength(MAX_TOOL_ARGUMENT_CHARS);

    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, (_, index) =>
      toolChunk({ index, id: `call_${String(index)}`, name: "web__search", args: "{}" }),
    );
    expect(runWithTools(callStream(...calls)).at(-1)).toEqual({
      type: "done",
      finishReason: "tool_calls",
    });
    expect(
      runWithTools(
        callStream(toolChunk({ index: 0, id: "c", name: "web__search", args: filler })),
      ).at(-1),
    ).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("rejects a tool call when no tools were offered", () => {
    expectMalformed([start(0, "c")], noTools);
  });

  it("never leaks the canary from argument text, ids or unknown tool names", () => {
    expectMalformed(
      callStream(toolChunk({ index: 0, id: "c", name: "web__search", args: `{"k":"${CANARY}` })),
    );
    expectMalformed(
      callStream(toolChunk({ index: 0, id: "c", name: "web__search", args: `["${CANARY}"]` })),
    );
    expectMalformed([start(0, `${CANARY}-id`), toolChunk({ index: 0, id: `${CANARY}-other` })]);
    expectMalformed([start(0, CANARY.repeat(100))]);
    expectMalformed([
      start(0, "c", `${CANARY}-name`),
      start(1, "d", `${CANARY}-name`),
      start(2, "c"),
    ]);
    expectMalformed([start(0, "c", CANARY), toolChunk({ index: 0, name: `${CANARY}-2` })]);
    expectMalformed([start(0, "c", `${CANARY}-name`), finishChunk("stop")]);
    expectMalformed([
      toolChunk({ index: 0, id: CANARY, name: `${CANARY}-name`, args: CANARY }),
      finishChunk("length"),
    ]);
  });
});

describe("createStreamMapper release of complete calls", () => {
  const call = (index: number, id: string, args = "{}"): string =>
    toolChunk({ index, id, name: "web__search", args });
  const usageChunk = JSON.stringify({
    choices: [],
    usage: { prompt_tokens: 4, completion_tokens: 2 },
  });

  it("emits no complete call before [DONE]", () => {
    const mapper = createStreamMapper(toolTable);
    const beforeDone = [
      call(0, "c1"),
      call(1, "c2"),
      finishChunk("tool_calls"),
      usageChunk,
    ].flatMap((payload) => mapper.accept(payload));

    expect(beforeDone.map((event) => event.type)).toEqual(["tool-call-delta", "tool-call-delta"]);
  });

  it("orders complete calls (by index), then usage, then done at [DONE]", () => {
    const mapper = createStreamMapper(toolTable);
    for (const payload of [call(1, "c2"), call(0, "c1"), finishChunk("tool_calls"), usageChunk]) {
      mapper.accept(payload);
    }

    const events = mapper.accept("[DONE]");

    expect(events.map((event) => event.type)).toEqual([
      "tool-call-complete",
      "tool-call-complete",
      "usage",
      "done",
    ]);
    expect(
      events.flatMap((event) => (event.type === "tool-call-complete" ? [event.toolCall.id] : [])),
    ).toEqual(["c1", "c2"]);
  });

  it("never exposes a complete call when the stream fails after the finish chunk", () => {
    const mapper = createStreamMapper(toolTable);
    const seen: ModelStreamEvent[] = [];
    const failure = (() => {
      try {
        for (const payload of [call(0, "c1"), finishChunk("tool_calls"), "not json"]) {
          seen.push(...mapper.accept(payload));
        }
      } catch (error) {
        return error;
      }
      return undefined;
    })();

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expect(seen.some((event) => event.type === "tool-call-complete")).toBe(false);
  });

  it("rejects a second finish reason after tool_calls", () => {
    expectMalformed([call(0, "c1"), finishChunk("tool_calls"), finishChunk("stop")]);
  });

  it("rejects tool_calls after a stop finish", () => {
    expectMalformed([textChunk("hi"), finishChunk("stop"), finishChunk("tool_calls")]);
  });

  it("rejects the same finish reason twice", () => {
    expectMalformed([textChunk("hi"), finishChunk("stop"), finishChunk("stop")]);
  });

  it("rejects text or tool fragments after the finish chunk", () => {
    expectMalformed([call(0, "c1"), finishChunk("tool_calls"), textChunk("more")]);
    expectMalformed([call(0, "c1"), finishChunk("tool_calls"), call(1, "c2")]);
  });

  it("still accepts empty chunks and a usage chunk after the finish chunk", () => {
    const events = runWithTools([
      call(0, "c1"),
      finishChunk("tool_calls"),
      chunk({ delta: {} }),
      usageChunk,
      "[DONE]",
    ]);

    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("rejects a streamed call with a hostile unoffered name without echoing it", () => {
    expectMalformed(
      callStream(toolChunk({ index: 0, id: "c", name: `rm -rf! ${CANARY}`, args: "{}" })),
    );
  });

  it("rejects streamed arguments that are too deep, non-finite or unsafe integers", () => {
    const deep = `${'{"a":'.repeat(40)}{}${"}".repeat(40)}`;
    for (const args of [deep, '{"a":1e999}', '{"a":9007199254740993}']) {
      expectMalformed(callStream(call(0, "c1", args)));
    }
  });

  describe("total argument budget", () => {
    const spaces = (length: number): string => `{${" ".repeat(length - 2)}}`;
    const callsTotalling = (overBy: number): string[] =>
      [
        MAX_TOOL_ARGUMENT_CHARS,
        MAX_TOOL_ARGUMENT_CHARS,
        MAX_TOOL_ARGUMENT_CHARS,
        MAX_TOOL_ARGUMENT_CHARS - 2,
        2 + overBy,
      ].map((size, index) => call(index, `c${String(index)}`, spaces(size)));

    it("accepts a turn exactly at the total cap", () => {
      expect(MAX_TOTAL_TOOL_ARGUMENT_CHARS).toBe(4 * MAX_TOOL_ARGUMENT_CHARS);

      expect(runWithTools(callStream(...callsTotalling(0))).at(-1)).toEqual({
        type: "done",
        finishReason: "tool_calls",
      });
    });

    it("rejects a turn one character over the total cap", () => {
      expectMalformed(callStream(...callsTotalling(1)));
    });
  });
});
