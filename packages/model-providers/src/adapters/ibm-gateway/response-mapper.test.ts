import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { MalformedResponseError } from "../../contracts/index.js";
import type { ModelRequest } from "../../contracts/index.js";
import {
  COST_HEADER_NAME,
  ISSUE_DESCRIPTION_MAX_CHARS,
  ISSUE_DESCRIPTION_MAX_PATHS,
  ISSUE_DESCRIPTION_TRUNCATION_MARKER,
  describeIssuePaths,
  fromChatCompletion as mapCompletion,
  parseCostUsd,
} from "./response-mapper.js";
import {
  MAX_TOOL_ARGUMENT_CHARS,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_TOTAL_TOOL_ARGUMENT_CHARS,
} from "./tool-arguments.js";
import { createToolNameTable } from "./tool-name-mapper.js";
import type { ToolNameTable } from "./tool-name-mapper.js";
import { MAX_TOKEN_COUNT } from "./wire-schema.js";
import { fixtureHeaders, loadFixture } from "./testing/load-fixture.js";

const CANARY = "sk-planted-canary-1234567890";

function captureFailure(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the action to throw");
}

function tableOffering(...names: string[]): ToolNameTable {
  const request: ModelRequest = {
    messages: [],
    tools: names.map((name) => ({ name, description: "d", inputSchema: {} })),
  };
  return createToolNameTable(request);
}

const NO_TOOLS = tableOffering();
const TIME_TABLE = tableOffering("get_current_time");

/** Text-only helper: no tools were offered. */
function fromChatCompletion(
  body: unknown,
  costHeader: string | null,
  table: ToolNameTable = NO_TOOLS,
) {
  return mapCompletion(body, costHeader, table);
}

function callsBody(
  calls: unknown[],
  finishReason: unknown = "tool_calls",
  content: unknown = "",
): Record<string, unknown> {
  return textBody({
    choices: [{ finish_reason: finishReason, message: { content, tool_calls: calls } }],
  });
}

function wireCall(id: string, name: string, args: string): Record<string, unknown> {
  return { id, type: "function", function: { name, arguments: args } };
}

function textBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    choices: [{ finish_reason: "stop", message: { content: "pong" } }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
    ...overrides,
  };
}

function choiceWith(
  finishReason: unknown,
  message: Record<string, unknown> = { content: "x" },
): Record<string, unknown> {
  return textBody({ choices: [{ finish_reason: finishReason, message }] });
}

describe("fromChatCompletion on the P1-03 fixtures", () => {
  it("maps openai-text with usage and the cost header", () => {
    const fixture = loadFixture("openai-text");
    const cost = fixtureHeaders(fixture).get(COST_HEADER_NAME);

    expect(fromChatCompletion(fixture.response.body, cost)).toEqual({
      message: { role: "assistant", content: [{ type: "text", text: "pong" }], toolCalls: [] },
      finishReason: "stop",
      usage: { inputTokens: 20, outputTokens: 4, costUsd: 7.999999999999999e-5 },
    });
  });

  it("maps the structured-output fixture as plain text", () => {
    const body = loadFixture("openai-structured-output").response.body;

    const response = fromChatCompletion(body, null);

    expect(response.finishReason).toBe("stop");
    expect(response.message.content[0]?.text).toContain("Paris");
  });

  it("maps the openai-tool-call fixture to one canonical tool call", () => {
    const fixture = loadFixture("openai-tool-call");

    const response = fromChatCompletion(
      fixture.response.body,
      fixtureHeaders(fixture).get(COST_HEADER_NAME),
      TIME_TABLE,
    );

    expect(response).toEqual({
      message: {
        role: "assistant",
        content: [],
        toolCalls: [
          { id: "tooluse_fixture_1", name: "get_current_time", arguments: { city: "Berlin" } },
        ],
      },
      finishReason: "tool_calls",
      usage: { inputTokens: 383, outputTokens: 52, costUsd: 0.001286 },
    });
  });

  it("maps the openai-parallel-tools fixture to two calls with distinct ids", () => {
    const response = fromChatCompletion(
      loadFixture("openai-parallel-tools").response.body,
      null,
      TIME_TABLE,
    );

    expect(response.finishReason).toBe("tool_calls");
    expect(response.message.toolCalls).toEqual([
      { id: "tooluse_fixture_1", name: "get_current_time", arguments: { city: "Berlin" } },
      { id: "tooluse_fixture_2", name: "get_current_time", arguments: { city: "Tokyo" } },
    ]);
  });
});

describe("fromChatCompletion edge cases", () => {
  it("maps finish_reason length", () => {
    expect(fromChatCompletion(choiceWith("length"), null).finishReason).toBe("length");
  });

  it("treats null or missing content as empty text", () => {
    const response = fromChatCompletion(choiceWith("stop", { content: null }), null);

    expect(response.message.content).toEqual([]);
  });

  it("accepts an empty or null tool_calls list when no tools were offered", () => {
    expect(() =>
      fromChatCompletion(choiceWith("stop", { content: "x", tool_calls: null }), null),
    ).not.toThrow();
    expect(() =>
      fromChatCompletion(choiceWith("stop", { content: "x", tool_calls: [] }), null),
    ).not.toThrow();
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "rejects the finish reason %s even though it exists on every object",
    (reason) => {
      expect(() => fromChatCompletion(choiceWith(reason), null)).toThrow(MalformedResponseError);
    },
  );

  it("omits cost when no header was sent", () => {
    expect(fromChatCompletion(textBody(), null).usage).toEqual({
      inputTokens: 3,
      outputTokens: 2,
    });
  });

  const malformedBodies: ReadonlyArray<readonly [string, unknown]> = [
    ["null body", null],
    ["string body", "oops"],
    ["empty object", {}],
    ["empty choices", textBody({ choices: [] })],
    ["null choices", textBody({ choices: null })],
    ["missing usage", { choices: textBody().choices }],
    ["negative token count", textBody({ usage: { prompt_tokens: -1, completion_tokens: 0 } })],
    ["fractional token count", textBody({ usage: { prompt_tokens: 1.5, completion_tokens: 0 } })],
    [
      "prompt tokens above the bound",
      textBody({ usage: { prompt_tokens: MAX_TOKEN_COUNT + 1, completion_tokens: 0 } }),
    ],
    [
      "completion tokens above the bound",
      textBody({ usage: { prompt_tokens: 0, completion_tokens: Number.MAX_SAFE_INTEGER } }),
    ],
    ["unknown finish reason", choiceWith("content_filter")],
    ["null finish reason", choiceWith(null)],
    ["tool_calls finish reason without calls", choiceWith("tool_calls")],
    [
      "tool call without an id",
      choiceWith("tool_calls", {
        content: "",
        tool_calls: [{ function: { name: "a", arguments: "{}" } }],
      }),
    ],
    [
      "tool call without a function",
      choiceWith("tool_calls", { content: "", tool_calls: [{ id: "x" }] }),
    ],
    [
      "non-string arguments",
      choiceWith("tool_calls", {
        content: "",
        tool_calls: [{ id: "x", function: { name: "a", arguments: {} } }],
      }),
    ],
    ["non-string content", choiceWith("stop", { content: 42 })],
  ];

  it.each(malformedBodies)("rejects a %s as malformed", (_name, body) => {
    expect(() => fromChatCompletion(body, null)).toThrow(MalformedResponseError);
  });

  it("keeps received values out of the error message and sets no cause", () => {
    const secret = "sk-planted-canary-1234567890";
    const body = textBody({ usage: { prompt_tokens: secret, completion_tokens: 0 } });

    const error = captureError(() => fromChatCompletion(body, null));

    expect(error).toBeInstanceOf(MalformedResponseError);
    expect(error.message).toContain("usage.prompt_tokens");
    expect(error.message).not.toContain(secret);
    expect(error.cause).toBeUndefined();
  });

  it("keeps an unknown finish reason value out of the message", () => {
    const secret = "sk-planted-canary-1234567890";

    const error = captureError(() => fromChatCompletion(choiceWith(secret), null));

    expect(error.message).not.toContain(secret);
  });
});

describe("fromChatCompletion tool calls", () => {
  const table = tableOffering("obsidian.search", "get_current_time");

  it("decodes dotted names through the table", () => {
    const body = callsBody([wireCall("c1", "obsidian__search", '{"query":"note"}')]);

    const { message } = fromChatCompletion(body, null, table);

    expect(message.toolCalls).toEqual([
      { id: "c1", name: "obsidian.search", arguments: { query: "note" } },
    ]);
  });

  it("keeps the order of parallel calls", () => {
    const body = callsBody([
      wireCall("c1", "get_current_time", '{"city":"A"}'),
      wireCall("c2", "obsidian__search", "{}"),
    ]);

    const { message } = fromChatCompletion(body, null, table);

    expect(message.toolCalls.map((call) => call.id)).toEqual(["c1", "c2"]);
  });

  it("keeps assistant text that comes with a call", () => {
    const body = callsBody([wireCall("c1", "get_current_time", "{}")], "tool_calls", "Looking.");

    const { message } = fromChatCompletion(body, null, table);

    expect(message.content).toEqual([{ type: "text", text: "Looking." }]);
  });

  it("accepts null content next to calls", () => {
    const body = callsBody([wireCall("c1", "get_current_time", "{}")], "tool_calls", null);

    expect(fromChatCompletion(body, null, table).message.content).toEqual([]);
  });

  it("surfaces an unknown tool name as it came, for the runtime to reject", () => {
    const body = callsBody([wireCall("c1", "not_offered", "{}")]);

    expect(fromChatCompletion(body, null, table).message.toolCalls[0]?.name).toBe("not_offered");
  });

  it("rejects a hostile unoffered name that could never be sent back, without echoing it", () => {
    const body = callsBody([wireCall("c1", `rm -rf! ${CANARY}`, "{}")]);

    const failure = captureFailure(() => fromChatCompletion(body, null, table));

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expect(failure.message).not.toContain(CANARY);
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(CANARY);
  });

  it("rejects an unoffered name over the wire length limit", () => {
    const body = callsBody([wireCall("c1", "n".repeat(65), "{}")]);

    expect(() => fromChatCompletion(body, null, table)).toThrow(MalformedResponseError);
  });

  it("rejects arguments nested deeper than the limit, a non-finite number and an unsafe integer", () => {
    const deep = `${'{"a":'.repeat(40)}{}${"}".repeat(40)}`;
    for (const args of [deep, '{"a":1e999}', '{"a":9007199254740993}']) {
      const body = callsBody([wireCall("c1", "get_current_time", args)]);

      expect(() => fromChatCompletion(body, null, table)).toThrow(MalformedResponseError);
    }
  });

  describe("total argument budget", () => {
    /** A valid object of exactly `length` characters (at least 2). */
    function argumentsOfLength(length: number): string {
      return `{${" ".repeat(length - 2)}}`;
    }

    /** Three full-size calls, then two that add up to the cap plus `overBy`. */
    function callsTotalling(overBy: number): unknown {
      const sizes = [
        MAX_TOOL_ARGUMENT_CHARS,
        MAX_TOOL_ARGUMENT_CHARS,
        MAX_TOOL_ARGUMENT_CHARS,
        MAX_TOOL_ARGUMENT_CHARS - 2,
        2 + overBy,
      ];
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(
        MAX_TOTAL_TOOL_ARGUMENT_CHARS + overBy,
      );
      return callsBody(
        sizes.map((size, index) =>
          wireCall(`c${String(index)}`, "get_current_time", argumentsOfLength(size)),
        ),
      );
    }

    it("accepts a turn exactly at the total cap", () => {
      const { message } = fromChatCompletion(callsTotalling(0), null, table);

      expect(message.toolCalls).toHaveLength(5);
    });

    it("rejects a turn one character over the total cap", () => {
      expect(() => fromChatCompletion(callsTotalling(1), null, table)).toThrow(
        MalformedResponseError,
      );
    });
  });

  it("treats empty arguments as an empty object", () => {
    const body = callsBody([wireCall("c1", "get_current_time", "")]);

    expect(fromChatCompletion(body, null, table).message.toolCalls[0]?.arguments).toEqual({});
  });

  it("accepts exactly the maximum number of calls", () => {
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, (_, index) =>
      wireCall(`c${String(index)}`, "get_current_time", "{}"),
    );

    expect(fromChatCompletion(callsBody(calls), null, table).message.toolCalls).toHaveLength(
      MAX_TOOL_CALLS_PER_TURN,
    );
  });

  const malformed: ReadonlyArray<readonly [string, unknown, ToolNameTable]> = [
    ["invalid JSON arguments", callsBody([wireCall("c1", "get_current_time", "{not json")]), table],
    ["array arguments", callsBody([wireCall("c1", "get_current_time", "[1]")]), table],
    ["string arguments", callsBody([wireCall("c1", "get_current_time", '"x"')]), table],
    ["null arguments", callsBody([wireCall("c1", "get_current_time", "null")]), table],
    [
      "length in the middle of a call",
      callsBody([wireCall("c1", "get_current_time", '{"city": "Ber')], "length"),
      table,
    ],
    [
      "length with complete-looking arguments",
      callsBody([wireCall("c1", "get_current_time", "{}")], "length"),
      table,
    ],
    [
      "calls with finish reason stop",
      callsBody([wireCall("c1", "get_current_time", "{}")], "stop"),
      table,
    ],
    [
      "duplicate ids",
      callsBody([
        wireCall("c1", "get_current_time", "{}"),
        wireCall("c1", "get_current_time", "{}"),
      ]),
      table,
    ],
    [
      "too many calls",
      callsBody(
        Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 1 }, (_, index) =>
          wireCall(`c${String(index)}`, "get_current_time", "{}"),
        ),
      ),
      table,
    ],
    [
      "calls when no tool was offered",
      callsBody([wireCall("c1", "get_current_time", "{}")]),
      NO_TOOLS,
    ],
    ["empty id", callsBody([wireCall("", "get_current_time", "{}")]), table],
    ["empty name", callsBody([wireCall("c1", "", "{}")]), table],
    ["tool_calls finish reason with an empty list", callsBody([]), table],
  ];

  it.each(malformed)("rejects %s as malformed", (_name, body, offered) => {
    expect(() => fromChatCompletion(body, null, offered)).toThrow(MalformedResponseError);
  });

  describe("planted canary", () => {
    const secretArguments = JSON.stringify({ token: CANARY });
    const leakCases: ReadonlyArray<readonly [string, unknown]> = [
      [
        "argument text that is not an object",
        callsBody([wireCall("c1", "get_current_time", `["${CANARY}"`)]),
      ],
      [
        "argument text of the wrong type",
        callsBody([wireCall("c1", "get_current_time", `"${CANARY}"`)]),
      ],
      [
        "a truncated call",
        callsBody([wireCall("c1", "get_current_time", secretArguments.slice(0, -2))], "length"),
      ],
      [
        "a call with a stop finish reason",
        callsBody([wireCall("c1", "get_current_time", secretArguments)], "stop"),
      ],
      [
        "a duplicated call id",
        callsBody([
          wireCall(CANARY, "get_current_time", "{}"),
          wireCall(CANARY, "get_current_time", "{}"),
        ]),
      ],
      ["an oversized call id", callsBody([wireCall(CANARY.repeat(20), "get_current_time", "{}")])],
      [
        "an unknown tool name when no tool was offered",
        callsBody([wireCall("c1", CANARY, secretArguments)]),
      ],
      [
        "an unknown tool name with invalid arguments",
        callsBody([wireCall("c1", CANARY, `{${CANARY}`)]),
      ],
      [
        "a schema-failing call field",
        callsBody([{ id: CANARY, function: { name: "a", arguments: 5 } }]),
      ],
      [
        "a schema-failing finish reason",
        callsBody([wireCall("c1", "get_current_time", "{}")], CANARY),
      ],
    ];

    it.each(leakCases)("never appears in the error for %s", (_name, body) => {
      const offered = _name.includes("no tool was offered") ? NO_TOOLS : table;

      const error = captureError(() => fromChatCompletion(body, null, offered));

      expect(error).toBeInstanceOf(MalformedResponseError);
      expect(error.message).not.toContain(CANARY);
      expect(inspect(error, { depth: null, showHidden: true })).not.toContain(CANARY);
    });
  });
});

describe("parseCostUsd", () => {
  const rows: ReadonlyArray<readonly [string | null, number | undefined]> = [
    ["7.999999999999999e-05", 7.999999999999999e-5],
    ["0", 0],
    ["0.0123", 0.0123],
    [null, undefined],
    ["", undefined],
    ["  ", undefined],
    ["-0.5", undefined],
    ["NaN", undefined],
    ["Infinity", undefined],
    ["abc", undefined],
  ];

  it.each(rows)("parses %j as %j", (header, expected) => {
    expect(parseCostUsd(header)).toBe(expected);
  });
});

function captureError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }
  throw new Error("Expected the action to throw");
}

describe("parseCostUsd", () => {
  it.each([
    ["0.0123", 0.0123],
    ["0", 0],
    ["7.999999999999999e-05", 7.999999999999999e-5],
    [" 0.5 ", 0.5],
  ])("accepts %j", (header, expected) => {
    expect(parseCostUsd(header)).toBe(expected);
  });

  it.each(["0x10", "1e3", "-1", "abc", "", "  ", "1e-", "Infinity", "NaN", "1,5", ".5", null])(
    "ignores %j",
    (header) => {
      expect(parseCostUsd(header)).toBeUndefined();
    },
  );
});

describe("token count bound", () => {
  it("accepts a count at the bound", () => {
    const body = textBody({
      usage: { prompt_tokens: MAX_TOKEN_COUNT, completion_tokens: MAX_TOKEN_COUNT },
    });

    expect(fromChatCompletion(body, null).usage).toEqual({
      inputTokens: MAX_TOKEN_COUNT,
      outputTokens: MAX_TOKEN_COUNT,
    });
  });
});

describe("describeIssuePaths cap", () => {
  const SECRET = "sk-planted-canary-1234567890";

  function issuesOf(body: unknown) {
    const error = captureError(() => fromChatCompletion(body, null));
    return error.message;
  }

  it("collapses array indices, so one bad field in many items is one path", () => {
    const choices = Array.from({ length: 50 }, () => ({ finish_reason: 5, message: {} }));

    const message = issuesOf({ choices, usage: { prompt_tokens: 1, completion_tokens: 1 } });

    expect(message).toBe("Gateway response failed validation at: choices[].finish_reason");
  });

  it("lists at most the first few unique paths and marks the cut", () => {
    const wrongTypes = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`field${String(index)}`, 1]),
    );
    const schemaLike = {
      issues: Object.keys(wrongTypes).map((key) => ({ path: [key] })),
    };

    const description = describeIssuePaths(schemaLike as never);

    const listed = description.replace(ISSUE_DESCRIPTION_TRUNCATION_MARKER, "").split(", ");
    expect(listed.filter((path) => path !== "")).toHaveLength(ISSUE_DESCRIPTION_MAX_PATHS);
    expect(description.endsWith(ISSUE_DESCRIPTION_TRUNCATION_MARKER)).toBe(true);
  });

  it("does not mark a description that lists every path", () => {
    const description = describeIssuePaths({ issues: [{ path: ["a"] }, { path: ["b"] }] } as never);

    expect(description).toBe("a, b");
  });

  it("never exceeds the length limit, even for long path segments", () => {
    const longKey = "k".repeat(500);

    const description = describeIssuePaths({ issues: [{ path: [longKey, "x"] }] } as never);

    expect(description.length).toBeLessThanOrEqual(ISSUE_DESCRIPTION_MAX_CHARS);
    expect(description.endsWith(ISSUE_DESCRIPTION_TRUNCATION_MARKER)).toBe(true);
  });

  it("stays small for hundreds of thousands of issues", () => {
    const choices = Array.from({ length: 300_000 }, () => 1);

    const message = issuesOf({ choices, usage: { prompt_tokens: 1, completion_tokens: 1 } });

    expect(message.length).toBeLessThan(ISSUE_DESCRIPTION_MAX_CHARS + 100);
  });

  it("keeps received values out of the description", () => {
    const message = issuesOf({
      choices: [{ finish_reason: SECRET, message: { content: { [SECRET]: SECRET } } }],
      usage: { prompt_tokens: SECRET, completion_tokens: 0 },
    });

    expect(message).not.toContain(SECRET);
  });
});
