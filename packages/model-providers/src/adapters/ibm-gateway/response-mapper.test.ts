import { describe, expect, it } from "vitest";
import { MalformedResponseError } from "../../contracts/index.js";
import {
  COST_HEADER_NAME,
  ISSUE_DESCRIPTION_MAX_CHARS,
  ISSUE_DESCRIPTION_MAX_PATHS,
  ISSUE_DESCRIPTION_TRUNCATION_MARKER,
  describeIssuePaths,
  fromChatCompletion,
  parseCostUsd,
} from "./response-mapper.js";
import { MAX_TOKEN_COUNT } from "./wire-schema.js";
import { fixtureHeaders, loadFixture } from "./testing/load-fixture.js";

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

  it.each(["openai-tool-call", "openai-parallel-tools"])(
    "rejects %s as malformed until tool calling exists (P1-06)",
    (name) => {
      expect(() => fromChatCompletion(loadFixture(name).response.body, null)).toThrow(
        MalformedResponseError,
      );
    },
  );
});

describe("fromChatCompletion edge cases", () => {
  it("maps finish_reason length", () => {
    expect(fromChatCompletion(choiceWith("length"), null).finishReason).toBe("length");
  });

  it("treats null or missing content as empty text", () => {
    const response = fromChatCompletion(choiceWith("stop", { content: null }), null);

    expect(response.message.content).toEqual([]);
  });

  it("accepts an empty tool_calls list", () => {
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
    ["tool_calls finish reason", choiceWith("tool_calls")],
    ["unexpected tool calls", choiceWith("stop", { content: "", tool_calls: [{ id: "x" }] })],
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
