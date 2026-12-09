import { systemMessage, type Message, type StoredMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { buildContext } from "./build-context.js";
import { estimateMessageTokens, estimateToolDefinitionTokens } from "./message-tokens.js";
import {
  at,
  call,
  createRowFactory,
  deepFreeze,
  perCharacter,
  textOf,
  textsOf,
  toolDefinition,
} from "./testing/history-fixtures.js";
import { ContextBuildError } from "./types.js";
import type { ContextInput, RetrievedItem } from "./types.js";

const SYSTEM_PROMPT = "You are a test assistant.";
const BIG_BUDGET = 1_000_000;
const deps = { estimateTokens: perCharacter };

function input(history: readonly StoredMessage[], overrides: Partial<ContextInput> = {}) {
  return {
    systemPrompt: SYSTEM_PROMPT,
    history,
    retrieved: [],
    offeredTools: [],
    budgetTokens: BIG_BUDGET,
    ...overrides,
  } satisfies ContextInput;
}

function cost(messages: readonly Message[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message, perCharacter), 0);
}

function build(history: readonly StoredMessage[], overrides: Partial<ContextInput> = {}) {
  return buildContext(input(history, overrides), deps);
}

describe("buildContext: validation", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "refuses the budget %s",
    (budgetTokens) => {
      const rows = createRowFactory();

      expect(() => build([rows.user("q")], { budgetTokens })).toThrow(
        expect.objectContaining({ name: "ContextBuildError", code: "invalid_budget" }),
      );
    },
  );

  it("refuses an empty history", () => {
    expect(() => build([])).toThrow(
      expect.objectContaining({ name: "ContextBuildError", code: "no_current_user_message" }),
    );
  });

  it("refuses a history whose last row is not a user row", () => {
    const rows = createRowFactory();

    expect(() => build([rows.user("q"), rows.answer("a")])).toThrow(ContextBuildError);
    expect(() => build([rows.answer("a")])).toThrow(ContextBuildError);
  });

  it("does not quote its input in the error", () => {
    const rows = createRowFactory();

    let message = "";
    try {
      build([rows.user("q"), rows.answer("SECRET-TEXT")]);
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }

    expect(message).not.toBe("");
    expect(message).not.toContain("SECRET");
  });
});

describe("buildContext: message order", () => {
  it("starts with exactly one system message and keeps turns oldest to newest", () => {
    const rows = createRowFactory();
    const built = build([
      rows.user("u1"),
      rows.answer("a1"),
      rows.user("u2"),
      rows.answer("a2"),
      rows.user("u3"),
    ]);

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "u1", "a1", "u2", "a2", "u3"]);
    expect(built.messages.filter((message) => message.role === "system")).toHaveLength(1);
    expect(built.messages[0]).toEqual(systemMessage(SYSTEM_PROMPT));
  });

  it("returns a system plus the user message for a first message", () => {
    const rows = createRowFactory();

    expect(textsOf(build([rows.user("hello")]).messages)).toEqual([SYSTEM_PROMPT, "hello"]);
  });

  it("drops failed, cancelled, streaming and empty assistant rows", () => {
    const rows = createRowFactory();
    const built = build([
      rows.user("u1"),
      rows.answer("partial", "streaming"),
      rows.user("u2"),
      rows.answer("bad", "failed"),
      rows.user("u3"),
      rows.answer("", "complete"),
      rows.user("u4"),
    ]);

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "u1", "u2", "u3", "u4"]);
  });

  it("keeps consecutive user messages as separate messages", () => {
    const rows = createRowFactory();
    const built = build([rows.user("u1", "failed"), rows.user("u2", "cancelled"), rows.user("u3")]);

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "u1", "u2", "u3"]);
  });

  it("drops leading assistant rows and stored system rows", () => {
    const rows = createRowFactory();
    const built = build([
      rows.answer("orphan"),
      rows.raw(systemMessage("old prompt")),
      rows.user("u1"),
      rows.answer("a1"),
      rows.user("u2"),
    ]);

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "u1", "a1", "u2"]);
  });

  it("returns the stored message objects, not copies, for kept turns", () => {
    const rows = createRowFactory();
    const history = [rows.user("u1"), rows.answer("a1"), rows.user("u2")];
    const built = build(history);

    expect(built.messages[1]).toBe(history[0]?.message);
    expect(built.messages[2]).toBe(history[1]?.message);
    expect(built.messages[3]).toBe(history[2]?.message);
  });
});

describe("buildContext: token budget", () => {
  function conversation() {
    const rows = createRowFactory();
    return [
      rows.user("first question"),
      rows.answer("first answer"),
      rows.user("second question"),
      rows.answer("second answer"),
      rows.user("third question"),
    ];
  }

  const systemCost = cost([systemMessage(SYSTEM_PROMPT)]);

  it("keeps everything when the budget equals the exact sum, and drops the oldest turn with one token less", () => {
    const history = conversation();
    const everything = build(history).messages;
    const exact = cost(everything);

    const fits = build(history, { budgetTokens: exact });
    const oneLess = build(history, { budgetTokens: exact - 1 });

    expect(fits.messages).toHaveLength(everything.length);
    expect(fits.stats.estimatedInputTokens).toBe(exact);
    expect(fits.stats.turnsDropped).toBe(0);
    expect(textsOf(oneLess.messages)).toEqual([
      SYSTEM_PROMPT,
      "second question",
      "second answer",
      "third question",
    ]);
    expect(oneLess.stats.turnsDropped).toBe(1);
    expect(oneLess.stats.turnsKept).toBe(2);
    expect(oneLess.stats.overBudget).toBe(false);
  });

  it("drops a turn whole: its user message and its answer go together", () => {
    const history = conversation();
    const exact = cost(build(history).messages);

    const built = build(history, { budgetTokens: exact - 1 });

    expect(textsOf(built.messages)).not.toContain("first question");
    expect(textsOf(built.messages)).not.toContain("first answer");
  });

  it("keeps a contiguous newest suffix: an older small turn never skips over a newer big one", () => {
    const rows = createRowFactory();
    const history = [
      rows.user("tiny"),
      rows.answer("tiny"),
      rows.user("x".repeat(500)),
      rows.answer("y".repeat(500)),
      rows.user("now"),
    ];
    const budget = systemCost + cost([at(history, 4).message]) + 100;

    const built = build(history, { budgetTokens: budget });

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "now"]);
    expect(built.stats.turnsKept).toBe(1);
    expect(built.stats.turnsDropped).toBe(2);
  });

  it("includes an over-budget current user message whole, flags it and does not throw", () => {
    const rows = createRowFactory();
    const huge = "z".repeat(5_000);
    const built = build([rows.user("old"), rows.answer("old answer"), rows.user(huge)], {
      budgetTokens: 100,
    });

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, huge]);
    expect(built.stats.overBudget).toBe(true);
    expect(built.stats.turnsKept).toBe(1);
    expect(built.stats.turnsDropped).toBe(1);
    expect(built.stats.estimatedInputTokens).toBeGreaterThan(100);
  });

  it("flags overBudget only when the fixed parts plus the current message exceed the budget", () => {
    const rows = createRowFactory();
    const history = [rows.user("hello")];
    const exact = cost([systemMessage(SYSTEM_PROMPT), at(history, 0).message]);

    expect(build(history, { budgetTokens: exact }).stats.overBudget).toBe(false);
    expect(build(history, { budgetTokens: exact - 1 }).stats.overBudget).toBe(true);
  });

  it("counts offered tool definitions in the fixed cost", () => {
    const rows = createRowFactory();
    const history = [rows.user("hello")];
    const tool = toolDefinition();
    const exact =
      cost([systemMessage(SYSTEM_PROMPT), at(history, 0).message]) +
      estimateToolDefinitionTokens(tool, perCharacter);

    const fits = build(history, { offeredTools: [tool], budgetTokens: exact });
    const over = build(history, { offeredTools: [tool], budgetTokens: exact - 1 });

    expect(fits.stats.overBudget).toBe(false);
    expect(fits.stats.estimatedInputTokens).toBe(exact);
    expect(over.stats.overBudget).toBe(true);
  });

  it("counts turns AFTER filtering: 100 tool rows between two user turns do not push older turns out", () => {
    const rows = createRowFactory();
    const history: StoredMessage[] = [rows.user("u1"), rows.answer("a1"), rows.user("u2")];
    // A run that died after many tool rows: stray rows with no answer to keep.
    for (let index = 0; index < 100; index += 1) {
      history.push(rows.result("stray" + String(index)));
    }
    history.push(rows.user("u3"));

    const built = build(history);

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "u1", "a1", "u2", "u3"]);
    expect(built.stats.turnsKept).toBe(3);
    expect(built.stats.turnsDropped).toBe(0);
  });

  it("stats: estimatedInputTokens is the sum of the output messages and tool definitions", () => {
    const history = conversation();
    const tool = toolDefinition();
    const built = build(history, { offeredTools: [tool] });

    expect(built.stats.estimatedInputTokens).toBe(
      cost(built.messages) + estimateToolDefinitionTokens(tool, perCharacter),
    );
    expect(built.stats.budgetTokens).toBe(BIG_BUDGET);
  });

  it("defines turnsKept as including the current turn and turnsDropped as every other turn", () => {
    const history = conversation();
    const all = build(history);
    const trimmed = build(history, { budgetTokens: cost(all.messages) - 1 });

    expect(all.stats.turnsKept).toBe(3);
    expect(all.stats.turnsDropped).toBe(0);
    expect(trimmed.stats.turnsKept).toBe(2);
    expect(trimmed.stats.turnsDropped).toBe(1);
  });

  it("counts stored turns, not rows, in turnsDropped", () => {
    const rows = createRowFactory();
    const history = [
      rows.answer("headless"),
      rows.user("u1", "failed"),
      rows.user("u2"),
      rows.answer("a2"),
      rows.user("u3"),
    ];
    const built = build(history, { budgetTokens: 50 });

    // Headless rows are not a turn. The budget keeps only the current user message.
    expect(built.stats.turnsKept + built.stats.turnsDropped).toBe(3);
  });
});

describe("buildContext: tool exchanges", () => {
  function toolHistory() {
    const rows = createRowFactory();
    return [
      rows.user("q1"),
      rows.toolCalls([call("c1")]),
      rows.result("c1", "<anton:tool-result>one</anton:tool-result>"),
      rows.answer("a1"),
      rows.user("q2"),
    ];
  }

  it("omits earlier exchanges when no tools are offered", () => {
    const built = build(toolHistory());

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "q1", "a1", "q2"]);
    expect(built.stats.toolExchangesKept).toBe(0);
    expect(built.stats.slimTurns).toBe(0);
  });

  it("includes earlier exchanges in order when tools are offered", () => {
    const built = build(toolHistory(), { offeredTools: [toolDefinition()] });

    expect(textsOf(built.messages)).toEqual([
      SYSTEM_PROMPT,
      "q1",
      "[call c1]",
      "<anton:tool-result>one</anton:tool-result>",
      "a1",
      "q2",
    ]);
    expect(built.stats.toolExchangesKept).toBe(1);
    expect(built.stats.incompleteExchangesDropped).toBe(0);
  });

  it("passes the stored tool row through byte for byte and keeps isError", () => {
    const rows = createRowFactory();
    const content = '  <data>\n{"a":"&lt;"}\n</data>  ';
    const toolRow = rows.result("c1", content, "complete", true);
    const history = [
      rows.user("q1"),
      rows.toolCalls([call("c1")]),
      toolRow,
      rows.answer("a1"),
      rows.user("q2"),
    ];

    const built = build(history, { offeredTools: [toolDefinition()] });
    const out = built.messages[3];

    expect(out).toBe(toolRow.message);
    expect(out).toEqual({ role: "tool", toolCallId: "c1", content, isError: true });
  });

  it("falls back to the slim form when the full form does not fit, then continues with older turns", () => {
    const history = toolHistory();
    const tools = [toolDefinition()];
    const full = build(history, { offeredTools: tools });
    const slimBudget = full.stats.estimatedInputTokens - 1;

    const built = build(history, { offeredTools: tools, budgetTokens: slimBudget });

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "q1", "a1", "q2"]);
    expect(built.stats.slimTurns).toBe(1);
    expect(built.stats.toolExchangesKept).toBe(0);
    expect(built.stats.turnsDropped).toBe(0);
  });

  it("stops when even the slim form does not fit", () => {
    const history = toolHistory();
    const tools = [toolDefinition()];
    const slim = build(history, { offeredTools: tools, budgetTokens: BIG_BUDGET });
    const withoutOlderTurn = slim.stats.estimatedInputTokens - cost(slim.messages.slice(1, -1)); // everything except system, tools and the current message
    const minimal = withoutOlderTurn;

    const built = build(history, { offeredTools: tools, budgetTokens: minimal + 1 });

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "q2"]);
    expect(built.stats.turnsDropped).toBe(1);
  });

  it("keeps an exchange all or nothing: an incomplete one is dropped and counted, its answer stays", () => {
    const rows = createRowFactory();
    const history = [
      rows.user("q1"),
      rows.toolCalls([call("a"), call("b")]),
      rows.result("a"),
      rows.answer("a1"),
      rows.user("q2"),
    ];

    const built = build(history, { offeredTools: [toolDefinition()] });

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "q1", "a1", "q2"]);
    expect(built.stats.incompleteExchangesDropped).toBe(1);
    expect(built.stats.toolExchangesKept).toBe(0);
    expect(built.stats.slimTurns).toBe(0);
  });

  it("keeps the exchange of a run that stopped on a limit", () => {
    const rows = createRowFactory();
    const history = [
      rows.user("q1"),
      rows.toolCalls([call("c1")]),
      rows.result("c1"),
      rows.answer("Stopped: tool call limit reached."),
      rows.user("q2"),
    ];

    const built = build(history, { offeredTools: [toolDefinition()] });

    expect(built.stats.toolExchangesKept).toBe(1);
  });

  it("drops a dangling exchange with no answer", () => {
    const rows = createRowFactory();
    const history = [
      rows.user("q1"),
      rows.toolCalls([call("c1")]),
      rows.result("c1"),
      rows.user("q2"),
    ];

    const built = build(history, { offeredTools: [toolDefinition()] });

    expect(textsOf(built.messages)).toEqual([SYSTEM_PROMPT, "q1", "q2"]);
    expect(built.stats.incompleteExchangesDropped).toBe(1);
  });

  it("drops the OLDER exchange when a call id repeats across turns", () => {
    const rows = createRowFactory();
    const history = [
      rows.user("q1"),
      rows.toolCalls([call("dup")]),
      rows.result("dup", "old result"),
      rows.answer("a1"),
      rows.user("q2"),
      rows.toolCalls([call("dup")]),
      rows.result("dup", "new result"),
      rows.answer("a2"),
      rows.user("q3"),
    ];

    const built = build(history, { offeredTools: [toolDefinition()] });
    const texts = textsOf(built.messages);

    expect(texts).toContain("new result");
    expect(texts).not.toContain("old result");
    expect(texts).toContain("a1");
    expect(built.stats.toolExchangesKept).toBe(1);
    expect(built.stats.incompleteExchangesDropped).toBe(1);
  });

  it("does not let a dropped newer exchange block an older one with the same id", () => {
    const rows = createRowFactory();
    const history = [
      rows.user("q1"),
      rows.toolCalls([call("dup")]),
      rows.result("dup", "old result"),
      rows.answer("a1"),
      rows.user("q2"),
      // Dangling: invalid, so its id is not reserved.
      rows.toolCalls([call("dup")]),
      rows.result("dup", "dangling result"),
      rows.user("q3"),
    ];

    const built = build(history, { offeredTools: [toolDefinition()] });

    expect(textsOf(built.messages)).toContain("old result");
    expect(textsOf(built.messages)).not.toContain("dangling result");
  });

  it("does not reserve the ids of a newer exchange that was taken in its slim form", () => {
    const rows = createRowFactory();
    const history = [
      rows.user("q1"),
      rows.toolCalls([call("dup")]),
      rows.result("dup", "old result"),
      rows.answer("a1"),
      rows.user("q2"),
      rows.toolCalls([call("dup")]),
      rows.result("dup", "r".repeat(300)),
      rows.answer("a2"),
      rows.user("q3"),
    ];
    const tools = [toolDefinition()];
    const fixed = cost([systemMessage(SYSTEM_PROMPT), at(history, 8).message]);
    const toolCost = estimateToolDefinitionTokens(at(tools, 0), perCharacter);
    const slimNewer = cost([at(history, 4).message, at(history, 7).message]);
    const fullOlder = cost(history.slice(0, 4).map((row) => row.message));
    // The newer turn fits only slim; the older turn fits in full after it.
    const budgetTokens = fixed + toolCost + slimNewer + fullOlder;

    const built = build(history, { offeredTools: tools, budgetTokens });

    expect(textsOf(built.messages)).toContain("old result");
    expect(textsOf(built.messages)).not.toContain("r".repeat(300));
    expect(built.stats.slimTurns).toBe(1);
    expect(built.stats.toolExchangesKept).toBe(1);
  });

  it("counts a tool exchange in the cost: the exchange row and the tool row are priced", () => {
    const history = toolHistory();
    const tools = [toolDefinition()];
    const built = build(history, { offeredTools: tools });

    expect(built.stats.estimatedInputTokens).toBe(
      cost(built.messages) + estimateToolDefinitionTokens(at(tools, 0), perCharacter),
    );
  });
});

describe("buildContext: retrieved items", () => {
  const item = (text: string, overrides: Partial<RetrievedItem> = {}): RetrievedItem => ({
    source: "obsidian",
    trust: "user_note",
    ref: "Notes/a.md",
    text,
    ...overrides,
  });

  function userParts(message: Message | undefined): string[] {
    if (message?.role !== "user") throw new Error("expected a user message");
    return message.content.map((part) => (part.type === "text" ? part.text : ""));
  }

  it("puts the block in a message of its own right BEFORE the current user message", () => {
    const rows = createRowFactory();
    const history = [rows.user("old"), rows.answer("old answer"), rows.user("the question")];

    const built = build(history, { retrieved: [item("note one"), item("note two")] });
    const block = userParts(built.messages.at(-2));

    expect(built.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "user",
    ]);
    expect(block[0]).toContain("The user did not write this message");
    expect(block[1]).toContain('<anton:retrieved source="obsidian"');
    expect(block[1]).toContain('index="1"');
    expect(block[2]).toContain('index="2"');
    expect(block.at(-1)).toContain("End of retrieved reference data.");
    expect(userParts(built.messages.at(-1))).toEqual(["the question"]);
    expect(built.stats.retrievedItems).toBe(2);
  });

  it("never merges retrieved text into the user's own message or the system message", () => {
    const rows = createRowFactory();
    const built = build([rows.user("the question")], { retrieved: [item("SENTINEL-NOTE")] });

    expect(built.messages[0]).toEqual({ role: "system", content: SYSTEM_PROMPT });
    expect(userParts(built.messages.at(-1))).toEqual(["the question"]);
    expect(JSON.stringify(built.messages.at(-1))).not.toContain("SENTINEL-NOTE");
  });

  it("leaves the stored user message unchanged and does not mutate it", () => {
    const rows = createRowFactory();
    const history = deepFreeze([rows.user("q")]);

    const built = build(history, { retrieved: [item("x")] });

    expect(history[0]?.message).toEqual({ role: "user", content: [{ type: "text", text: "q" }] });
    expect(built.messages.at(-1)).toBe(history[0]?.message);
  });

  it("adds no message when retrieval did not run, and a fixed text when it found nothing", () => {
    const rows = createRowFactory();
    const history = [rows.user("q")];

    const off = build(history);
    const none = build(history, { retrievalSearched: true, retrieved: [] });

    expect(off.messages).toHaveLength(2);
    expect(off.messages.at(-1)).toBe(history[0]?.message);
    expect(none.messages).toHaveLength(3);
    expect(userParts(none.messages.at(-2))[0]).toContain("found nothing relevant");
    expect(userParts(none.messages.at(-2))[0]).toContain("Do not invent");
    expect(none.stats.retrievedItems).toBe(0);
  });

  it("says sources may conflict only when items come from more than one source", () => {
    const rows = createRowFactory();
    const same = build([rows.user("q")], {
      retrieved: [item("a"), item("b", { ref: "Notes/a.md" })],
    });
    const several = build([rows.user("q")], {
      retrieved: [item("a"), item("b", { ref: "Notes/b.md" })],
    });

    expect(userParts(same.messages.at(-2)).join("\n")).not.toContain("contradict");
    expect(userParts(several.messages.at(-2)).join("\n")).toContain("contradict");
  });

  it("prices the block in the fixed cost", () => {
    const rows = createRowFactory();
    const history = [rows.user("q")];
    const without = build(history);
    const withItems = build(history, { retrieved: [item("some note text")] });

    expect(withItems.stats.estimatedInputTokens).toBeGreaterThan(
      without.stats.estimatedInputTokens,
    );
    expect(withItems.stats.estimatedInputTokens).toBe(cost(withItems.messages));
  });

  it("limits the retrieved share of the budget", () => {
    const rows = createRowFactory();
    const big = item("w".repeat(50_000));

    const built = build([rows.user("q")], { retrieved: [big, big, big], budgetTokens: 4_000 });
    const framedChars = userParts(built.messages.at(-2)).reduce(
      (sum, part) => sum + part.length,
      0,
    );

    // 25% of 4000 tokens at the pessimistic rate is far below the three 50k-char items.
    expect(built.stats.retrievedItems).toBeLessThan(3);
    expect(framedChars).toBeLessThan(4_000 * 3);
  });

  it("uses a smaller configured share, never a larger one than the ceiling", () => {
    const rows = createRowFactory();
    const items = Array.from({ length: 8 }, (_, index) =>
      item("w".repeat(3_000), { ref: `n${String(index)}.md` }),
    );
    const charsFor = (share: number): number =>
      userParts(
        build([rows.user("q")], {
          retrieved: items,
          budgetTokens: 20_000,
          retrievedBudgetShare: share,
        }).messages.at(-2),
      ).reduce((sum, part) => sum + part.length, 0);

    expect(charsFor(0.05)).toBeLessThan(charsFor(0.15));
    expect(charsFor(0.9)).toBe(charsFor(0.25));
  });

  it("states that nothing fit when the fixed text fits but no item does", () => {
    const rows = createRowFactory();
    const built = build([rows.user("q")], {
      retrieved: [item("w".repeat(5_000))],
      budgetTokens: 4_000,
      retrievedBudgetShare: 0.1,
    });

    expect(built.stats.retrievedItems).toBe(0);
    expect(built.messages).toHaveLength(3);
    expect(userParts(built.messages.at(-2))[0]).toContain("did not fit");
  });

  it("leaves the message out when even the fixed text does not fit the share", () => {
    const rows = createRowFactory();
    const built = build([rows.user("q")], {
      retrieved: [item("w".repeat(5_000))],
      budgetTokens: 4_000,
      retrievedBudgetShare: 0.001,
    });

    expect(built.messages).toHaveLength(2);
    expect(built.stats.retrievedItems).toBe(0);
  });

  it("never pushes a context that fits over the budget: retrieval gets only what is left", () => {
    const rows = createRowFactory();
    // perCharacter prices one token per character: 3500 for the prompt, 400 for the question.
    const systemPrompt = "s".repeat(3_500);
    const history = [rows.user("q".repeat(400))];
    const base = build(history, { systemPrompt, budgetTokens: 4_000 });
    const withRetrieval = build(history, {
      systemPrompt,
      budgetTokens: 4_000,
      retrieved: [item("note text ".repeat(300))],
    });

    expect(base.stats.overBudget).toBe(false);
    expect(withRetrieval.stats.overBudget).toBe(false);
    expect(withRetrieval.stats.estimatedInputTokens).toBeLessThanOrEqual(4_000);
    expect(withRetrieval.messages).toHaveLength(base.messages.length);
    expect(withRetrieval.stats.retrievedItems).toBe(0);
  });

  it("keeps a retrieved item out of older turns, even when the budget drops them", () => {
    const rows = createRowFactory();
    const history = [rows.user("old"), rows.answer("old answer"), rows.user("question")];
    const built = build(history, { retrieved: [item("note")] });
    const joined = textsOf(built.messages.slice(0, -2)).join("\n");

    expect(joined).not.toContain("anton:retrieved");
  });
});

describe("buildContext: purity", () => {
  function sampleInput() {
    const rows = createRowFactory();
    return input(
      [
        rows.user("q1"),
        rows.toolCalls([call("c1")]),
        rows.result("c1"),
        rows.answer("a1"),
        rows.user("q2"),
        rows.answer("a2"),
        rows.user("q3"),
      ],
      {
        offeredTools: [toolDefinition()],
        retrieved: [{ source: "web", trust: "external_content", ref: "https://x", text: "t" }],
      },
    );
  }

  it("is deterministic over 100 runs", () => {
    const first = JSON.stringify(buildContext(sampleInput(), deps));

    for (let run = 0; run < 100; run += 1) {
      expect(JSON.stringify(buildContext(sampleInput(), deps))).toBe(first);
    }
  });

  it("works on deeply frozen input and does not mutate it", () => {
    const frozen = deepFreeze(sampleInput());
    const snapshot = JSON.stringify(frozen);

    expect(() => buildContext(frozen, deps)).not.toThrow();
    expect(JSON.stringify(frozen)).toBe(snapshot);
  });

  it("returns a fresh messages array and does not alias the input arrays", () => {
    const source = sampleInput();
    const built = buildContext(source, deps);

    expect(built.messages).not.toBe(source.history);
    expect(built.messages as unknown[]).not.toBe(source.retrieved);
    built.messages.push(systemMessage("tamper"));
    built.messages.reverse();

    expect(source.history).toHaveLength(7);
    expect(buildContext(source, deps).messages).toHaveLength(built.messages.length - 1);
  });

  it("does not call the estimator on anything but strings", () => {
    const seen: unknown[] = [];
    buildContext(sampleInput(), {
      estimateTokens: (text) => {
        seen.push(text);
        return text.length;
      },
    });

    expect(seen.every((value) => typeof value === "string")).toBe(true);
  });
});

describe("buildContext: system prompt", () => {
  it("uses the given prompt unchanged and never adds a second system message", () => {
    const rows = createRowFactory();
    const built = build([rows.user("q"), rows.answer("a"), rows.user("q2")], {
      systemPrompt: "custom prompt",
    });

    expect(built.messages[0]).toEqual({ role: "system", content: "custom prompt" });
    expect(built.messages.slice(1).every((message) => message.role !== "system")).toBe(true);
  });

  it("the last message is always the current user message", () => {
    const rows = createRowFactory();
    const history = [rows.user("q"), rows.answer("a"), rows.user("last")];

    expect(textOf(at(build(history).messages, build(history).messages.length - 1))).toBe("last");
  });
});
