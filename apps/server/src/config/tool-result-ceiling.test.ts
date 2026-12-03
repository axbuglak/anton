import {
  createResultBudget,
  frameToolResult,
  DEFAULT_RUN_RESULT_BUDGET_CHARS,
} from "@anton/agent-runtime";
import { RepositoryError, serializeBounded, toolResultMessage } from "@anton/domain";
import type { JsonValue } from "@anton/domain";
import { MAX_TOOL_ID_WIRE_LENGTH, MAX_TOOL_RESULT_CHARS } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { MAX_CONFIGURED_TOOL_RESULT_CHARS } from "./app-config.js";
import { ConfigError } from "./config-error.js";
import { loadConfig } from "./load-config.js";

// A tool result is stored as the content of a `role: "tool"` message. The row is JSON of a JSON
// payload, so a quote or a backslash is escaped twice. The write happens after the tool already
// ran, so a result that does not fit would fail the run after its side effect.

const LONGEST_TOOL_ID = "a".repeat(MAX_TOOL_ID_WIRE_LENGTH);
// Everything that expands when escaped, once by the frame and once more by the message JSON.
const WORST_CASE_FILLERS: readonly string[] = [
  '"',
  "\\",
  "<",
  "\u{7}",
  "\u{200b}",
  "\n",
  "\u{2028}",
  "\u{1f600}",
  '\\"<\u{7}',
];

function worstCaseValue(filler: string, characters: number): JsonValue {
  return filler.repeat(Math.ceil(characters / filler.length));
}

function frameAndSerialize(filler: string, maxResultChars: number): number {
  const framed = frameToolResult({
    toolId: LONGEST_TOOL_ID,
    value: worstCaseValue(filler, maxResultChars * 2),
    maxResultChars,
    budget: createResultBudget(DEFAULT_RUN_RESULT_BUDGET_CHARS * 10),
  });
  return serializeBounded(toolResultMessage("call_1", framed.text), "message").length;
}

describe("the tool result ceiling", () => {
  it("is below the registry hard cap, which is too big for a stored row", () => {
    expect(MAX_CONFIGURED_TOOL_RESULT_CHARS).toBeLessThan(MAX_TOOL_RESULT_CHARS);
    expect(() => frameAndSerialize('"', MAX_TOOL_RESULT_CHARS)).toThrow(RepositoryError);
  });

  it.each(WORST_CASE_FILLERS)(
    "stores the worst-case framed result of filler %j at the ceiling",
    (filler) => {
      expect(() => frameAndSerialize(filler, MAX_CONFIGURED_TOOL_RESULT_CHARS)).not.toThrow();
    },
  );

  it("accepts the ceiling and rejects one more, without echoing the value", () => {
    const accepted = loadConfig({
      ANTON_TOOL_MAX_RESULT_CHARS: String(MAX_CONFIGURED_TOOL_RESULT_CHARS),
    });
    expect(accepted.agent.maxToolResultChars).toBe(MAX_CONFIGURED_TOOL_RESULT_CHARS);

    const tooBig = String(MAX_CONFIGURED_TOOL_RESULT_CHARS + 1);
    try {
      loadConfig({ ANTON_TOOL_MAX_RESULT_CHARS: tooBig });
      expect.unreachable("the ceiling must be enforced");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const text = (error as ConfigError).message;
      expect(text).toContain("ANTON_TOOL_MAX_RESULT_CHARS");
      expect(text).not.toContain(tooBig);
      expect(text).toContain(String(MAX_CONFIGURED_TOOL_RESULT_CHARS));
    }
  });
});
