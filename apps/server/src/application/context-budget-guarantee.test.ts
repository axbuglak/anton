import { buildContext, createHeuristicEstimator } from "@anton/agent-runtime";
import { userMessage, type StoredMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { MAX_USER_TEXT_LENGTH } from "./chat-limits.js";
import { loadSystemPrompt } from "./load-system-prompt.js";
import { MIN_CONTEXT_BUDGET_TOKENS } from "../config/app-config.js";

// The guarantee behind the configured minimum (P3-05 second review, item 2): with the smallest
// budget the config accepts, the real system prompt and the real estimator, a user message of
// the longest accepted length is never "over budget", in any character class. Without it a valid
// message could be sent over the budget the operator chose, or the minimum would be a lie.
// Characters are built with fromCodePoint so no raw astral or CJK character sits in this file.

const CYRILLIC = String.fromCodePoint(0x0436);
const CJK = String.fromCodePoint(0x6f22);
const EMOJI = String.fromCodePoint(0x1f600);
const LATIN = "a";
const UTF16_UNITS_PER_EMOJI = 2;

const WORST_CASE_MESSAGES: readonly { name: string; text: string }[] = [
  { name: "Cyrillic", text: CYRILLIC.repeat(MAX_USER_TEXT_LENGTH) },
  { name: "CJK", text: CJK.repeat(MAX_USER_TEXT_LENGTH) },
  { name: "emoji (astral)", text: EMOJI.repeat(MAX_USER_TEXT_LENGTH / UTF16_UNITS_PER_EMOJI) },
  { name: "Latin", text: LATIN.repeat(MAX_USER_TEXT_LENGTH) },
];

function storedUserRow(text: string): StoredMessage {
  return {
    id: "msg_1",
    conversationId: "conv_1",
    sequence: 1,
    message: userMessage(text),
    status: "complete",
    providerMetadata: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("the minimum context budget", () => {
  const systemPrompt = loadSystemPrompt().text;
  const estimateTokens = createHeuristicEstimator();

  function build(text: string, budgetTokens: number) {
    return buildContext(
      {
        systemPrompt,
        history: [storedUserRow(text)],
        retrieved: [],
        offeredTools: [],
        budgetTokens,
      },
      { estimateTokens },
    );
  }

  it.each(WORST_CASE_MESSAGES)(
    "holds the real system prompt and a maximum-length $name message",
    ({ text }) => {
      expect(text.length).toBe(MAX_USER_TEXT_LENGTH);

      const { stats } = build(text, MIN_CONTEXT_BUDGET_TOKENS);

      expect(stats.overBudget).toBe(false);
      expect(stats.estimatedInputTokens).toBeLessThanOrEqual(MIN_CONTEXT_BUDGET_TOKENS);
    },
  );

  it("is not slack: the worst class uses most of it, and the previous minimum was too small", () => {
    const worst = Math.max(
      ...WORST_CASE_MESSAGES.map(({ text }) => build(text, MIN_CONTEXT_BUDGET_TOKENS)).map(
        ({ stats }) => stats.estimatedInputTokens,
      ),
    );
    const PREVIOUS_MINIMUM = 20_000;
    expect(worst).toBeGreaterThan(PREVIOUS_MINIMUM);
    expect(worst).toBeLessThanOrEqual(MIN_CONTEXT_BUDGET_TOKENS);
  });
});
