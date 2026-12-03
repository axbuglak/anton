import {
  assistantMessage,
  systemMessage,
  toolResultMessage,
  userMessage,
  type Message,
  type MessageStatus,
  type StoredMessage,
  type ToolCall,
} from "@anton/domain";
import { describe, expect, it } from "vitest";
import { segmentTurns, selectTurnForm } from "./history-turns.js";
import type { TurnFormOptions } from "./history-turns.js";

const WITH_TOOLS: TurnFormOptions = { includeToolExchanges: true, usedCallIds: new Set() };
const WIRE_LIMIT = 64;

let nextSequence = 1;

function row(message: Message, status: MessageStatus = "complete"): StoredMessage {
  const sequence = nextSequence;
  nextSequence += 1;
  return {
    id: "msg_" + String(sequence),
    conversationId: "conv_1",
    sequence,
    message,
    status,
    providerMetadata: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const user = (text: string, status: MessageStatus = "complete") => row(userMessage(text), status);
const answer = (text: string, status: MessageStatus = "complete") =>
  row(assistantMessage(text), status);
const call = (id: string, name = "test.echo"): ToolCall => ({ id, name, arguments: { q: id } });
const toolCallRow = (calls: readonly ToolCall[], status: MessageStatus = "complete") =>
  row(assistantMessage("", calls), status);
const result = (id: string, content = "result " + id, status: MessageStatus = "complete") =>
  row(toolResultMessage(id, content), status);

function turnOf(...rows: StoredMessage[]) {
  const turn = segmentTurns(rows)[0];
  if (turn === undefined) {
    throw new Error("test setup: no turn");
  }
  return turn;
}

function texts(messages: readonly Message[] | null): string[] {
  return (messages ?? []).map((message) => {
    switch (message.role) {
      case "system":
      case "tool":
        return message.content;
      case "user":
        return message.content
          .map((part) => (part.type === "text" ? part.text : "<image>"))
          .join("");
      case "assistant":
        return (
          message.content.map((part) => part.text).join("") +
          message.toolCalls.map((toolCall) => "[call " + toolCall.id + "]").join("")
        );
    }
  });
}

describe("segmentTurns", () => {
  it("returns no turns for an empty history", () => {
    expect(segmentTurns([])).toEqual([]);
  });

  it("starts a turn at every user row and keeps the rows after it in stored order", () => {
    const rows = [user("u1"), answer("a1"), user("u2"), answer("a2")];
    const turns = segmentTurns(rows);

    expect(turns.map((turn) => turn.user)).toEqual([rows[0], rows[2]]);
    expect(turns.map((turn) => turn.rest)).toEqual([[rows[1]], [rows[3]]]);
  });

  it("drops leading rows that have no user row before them", () => {
    const turns = segmentTurns([answer("orphan"), result("x"), answer("orphan2"), user("u1")]);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.rest).toEqual([]);
  });

  it("returns no turns when there is no user row", () => {
    expect(segmentTurns([answer("a"), answer("b")])).toEqual([]);
  });

  it("drops stored system rows", () => {
    const rows = [
      row(systemMessage("old prompt")),
      user("u1"),
      row(systemMessage("x")),
      answer("a"),
    ];
    const turns = segmentTurns(rows);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.rest).toEqual([rows[3]]);
  });

  it("makes consecutive user rows separate, unmerged turns", () => {
    const rows = [user("u1", "failed"), user("u2", "cancelled"), user("u3")];
    const turns = segmentTurns(rows);

    expect(turns.map((turn) => turn.user)).toEqual(rows);
    expect(turns.every((turn) => turn.rest.length === 0)).toBe(true);
  });

  it("does not mutate or alias its input", () => {
    const rows = Object.freeze([user("u1"), answer("a1")]);

    expect(() => segmentTurns(rows)).not.toThrow();
  });
});

describe("selectTurnForm: plain turns", () => {
  it("returns user and answer as the slim form and no full form", () => {
    const turn = turnOf(user("q"), answer("a"));
    const forms = selectTurnForm(turn, WITH_TOOLS);

    expect(texts(forms.slim)).toEqual(["q", "a"]);
    expect(forms.full).toBeNull();
    expect(forms.exchangeCount).toBe(0);
    expect(forms.incompleteExchangesDropped).toBe(0);
    expect(forms.callIds).toEqual([]);
  });

  it("keeps a user row of any status", () => {
    const forms = selectTurnForm(turnOf(user("q", "failed")), WITH_TOOLS);

    expect(texts(forms.slim)).toEqual(["q"]);
  });

  it.each(["streaming", "failed", "cancelled"] as const)("drops a %s assistant row", (status) => {
    const forms = selectTurnForm(turnOf(user("q"), answer("partial", status)), WITH_TOOLS);

    expect(texts(forms.slim)).toEqual(["q"]);
  });

  it("drops an assistant row with no text, which old runs could leave", () => {
    const forms = selectTurnForm(turnOf(user("q"), answer("")), WITH_TOOLS);

    expect(texts(forms.slim)).toEqual(["q"]);
  });

  it("returns the stored message objects themselves, not copies", () => {
    const rows = [user("q"), answer("a")];
    const forms = selectTurnForm(turnOf(...rows), WITH_TOOLS);

    expect(forms.slim[0]).toBe(rows[0]?.message);
    expect(forms.slim[1]).toBe(rows[1]?.message);
  });
});

describe("selectTurnForm: valid exchanges", () => {
  function usedTurn() {
    return turnOf(
      user("q"),
      toolCallRow([call("c1")]),
      result("c1", "<anton:tool-result>frame</anton:tool-result>"),
      answer("final"),
    );
  }

  it("builds a full form of user, assistant call row, tool row and answer in stored order", () => {
    const forms = selectTurnForm(usedTurn(), WITH_TOOLS);

    expect(texts(forms.full)).toEqual([
      "q",
      "[call c1]",
      "<anton:tool-result>frame</anton:tool-result>",
      "final",
    ]);
    expect(texts(forms.slim)).toEqual(["q", "final"]);
    expect(forms.exchangeCount).toBe(1);
    expect(forms.callIds).toEqual(["c1"]);
    expect(forms.incompleteExchangesDropped).toBe(0);
  });

  it("passes tool row content and isError through byte for byte", () => {
    const content = '  <data>\n{"a":"&lt;"}\n</data>  \u{0}\u{202e}';
    const rows = [
      user("q"),
      toolCallRow([call("c1")]),
      row({ role: "tool", toolCallId: "c1", content, isError: true }),
      answer("final"),
    ];
    const forms = selectTurnForm(turnOf(...rows), WITH_TOOLS);

    expect(forms.full?.[2]).toBe(rows[2]?.message);
    expect(forms.full?.[2]).toEqual({ role: "tool", toolCallId: "c1", content, isError: true });
  });

  it("keeps the exchange of a run that stopped on a limit, because the notice is a plain answer", () => {
    const rows = [
      user("q"),
      toolCallRow([call("c1")]),
      result("c1"),
      answer("I stopped: the tool call limit was reached."),
    ];

    expect(selectTurnForm(turnOf(...rows), WITH_TOOLS).exchangeCount).toBe(1);
  });

  it("keeps several exchanges and parallel calls in one turn, with all their call ids", () => {
    const forms = selectTurnForm(
      turnOf(
        user("q"),
        toolCallRow([call("a"), call("b")]),
        result("b"),
        result("a"),
        toolCallRow([call("c")]),
        result("c"),
        answer("final"),
      ),
      WITH_TOOLS,
    );

    expect(forms.exchangeCount).toBe(2);
    expect(forms.callIds).toEqual(["a", "b", "c"]);
    expect(texts(forms.full)).toEqual([
      "q",
      "[call a][call b]",
      "result b",
      "result a",
      "[call c]",
      "result c",
      "final",
    ]);
  });

  it("keeps a mid-turn text row between exchanges in stored order", () => {
    const forms = selectTurnForm(
      turnOf(
        user("q"),
        toolCallRow([call("a")]),
        result("a"),
        answer("interim"),
        toolCallRow([call("b")]),
        result("b"),
        answer("final"),
      ),
      WITH_TOOLS,
    );

    expect(texts(forms.full)).toEqual([
      "q",
      "[call a]",
      "result a",
      "interim",
      "[call b]",
      "result b",
      "final",
    ]);
  });

  it("does not offer a full form, nor count anything, when tool exchanges are excluded", () => {
    const forms = selectTurnForm(usedTurn(), { ...WITH_TOOLS, includeToolExchanges: false });

    expect(forms.full).toBeNull();
    expect(forms.exchangeCount).toBe(0);
    expect(forms.callIds).toEqual([]);
    expect(forms.incompleteExchangesDropped).toBe(0);
    expect(texts(forms.slim)).toEqual(["q", "final"]);
  });

  it("keeps an exchange of a tool that is no longer offered or registered", () => {
    const forms = selectTurnForm(
      turnOf(user("q"), toolCallRow([call("c1", "gone.tool")]), result("c1"), answer("final")),
      WITH_TOOLS,
    );

    expect(forms.exchangeCount).toBe(1);
  });

  it("keeps an assistant row that has both text and calls as written", () => {
    const rows = [
      user("q"),
      row(assistantMessage("let me check", [call("c1")])),
      result("c1"),
      answer("final"),
    ];
    const forms = selectTurnForm(turnOf(...rows), WITH_TOOLS);

    expect(forms.full?.[1]).toBe(rows[1]?.message);
  });

  it("preserves the isError flag of a failed tool result", () => {
    const failed = row(toolResultMessage("c1", "boom", true));
    const forms = selectTurnForm(
      turnOf(user("q"), toolCallRow([call("c1")]), failed, answer("final")),
      WITH_TOOLS,
    );

    expect(forms.full?.[2]).toMatchObject({ role: "tool", isError: true, content: "boom" });
  });
});

describe("selectTurnForm: incomplete exchanges", () => {
  const variants: [string, () => StoredMessage[]][] = [
    [
      "fewer tool rows than calls",
      () => [user("q"), toolCallRow([call("a"), call("b")]), result("a"), answer("final")],
    ],
    ["no tool rows at all", () => [user("q"), toolCallRow([call("a")]), answer("final")]],
    [
      "an extra tool row",
      () => [user("q"), toolCallRow([call("a")]), result("a"), result("b"), answer("final")],
    ],
    [
      "a tool row with a wrong id",
      () => [user("q"), toolCallRow([call("a")]), result("zzz"), answer("final")],
    ],
    [
      "a duplicate tool row for one call",
      () => [
        user("q"),
        toolCallRow([call("a"), call("b")]),
        result("a"),
        result("a"),
        answer("final"),
      ],
    ],
    [
      "duplicate call ids inside one assistant row",
      () => [
        user("q"),
        toolCallRow([call("a"), call("a")]),
        result("a"),
        result("a"),
        answer("final"),
      ],
    ],
    [
      "a streaming tool row",
      () => [user("q"), toolCallRow([call("a")]), result("a", "x", "streaming"), answer("final")],
    ],
    [
      "a failed tool row",
      () => [user("q"), toolCallRow([call("a")]), result("a", "x", "failed"), answer("final")],
    ],
    [
      "a cancelled tool row",
      () => [user("q"), toolCallRow([call("a")]), result("a", "x", "cancelled"), answer("final")],
    ],
    [
      "a failed assistant call row",
      () => [user("q"), toolCallRow([call("a")], "failed"), result("a"), answer("final")],
    ],
    [
      "a streaming assistant call row",
      () => [user("q"), toolCallRow([call("a")], "streaming"), result("a"), answer("final")],
    ],
    [
      "a dangling exchange with no answer after it",
      () => [user("q"), toolCallRow([call("a")]), result("a")],
    ],
    [
      "a dangling exchange followed only by a failed answer",
      () => [user("q"), toolCallRow([call("a")]), result("a"), answer("x", "failed")],
    ],
    [
      "a dangling exchange after the last answer",
      () => [
        user("q"),
        toolCallRow([call("a")]),
        result("a"),
        answer("interim"),
        toolCallRow([call("b")]),
        result("b"),
      ],
    ],
    [
      "a tool row separated from its call row by a plain answer",
      () => [user("q"), toolCallRow([call("a")]), answer("mid"), result("a"), answer("final")],
    ],
  ];

  it.each(variants)("drops the exchange and counts it: %s", (_label, build) => {
    const forms = selectTurnForm(turnOf(...build()), WITH_TOOLS);

    expect(forms.full).toBeNull();
    expect(forms.exchangeCount).toBe(0);
    expect(forms.callIds).toEqual([]);
    expect(forms.incompleteExchangesDropped).toBeGreaterThanOrEqual(1);
    expect(
      texts(forms.slim).every((text) => !text.startsWith("result") && !text.includes("[call")),
    ).toBe(true);
  });

  it("counts an incomplete exchange even when exchanges are excluded", () => {
    const forms = selectTurnForm(turnOf(user("q"), toolCallRow([call("a")]), answer("final")), {
      ...WITH_TOOLS,
      includeToolExchanges: false,
    });

    expect(forms.incompleteExchangesDropped).toBe(1);
  });

  it("falls back to the slim form for the WHOLE turn when one of its exchanges is invalid", () => {
    const forms = selectTurnForm(
      turnOf(
        user("q"),
        toolCallRow([call("a")]),
        result("a"),
        toolCallRow([call("b")]),
        answer("final"),
      ),
      WITH_TOOLS,
    );

    expect(forms.full).toBeNull();
    expect(forms.exchangeCount).toBe(0);
    expect(forms.incompleteExchangesDropped).toBe(1);
    expect(texts(forms.slim)).toEqual(["q", "final"]);
  });

  it("drops stray tool rows that follow no assistant call row", () => {
    const forms = selectTurnForm(
      turnOf(user("q"), result("stray"), answer("a"), result("stray2")),
      WITH_TOOLS,
    );

    expect(texts(forms.slim)).toEqual(["q", "a"]);
    expect(forms.full).toBeNull();
    expect(forms.incompleteExchangesDropped).toBe(0);
  });
});

describe("selectTurnForm: tool name shape", () => {
  const dots = (count: number, length: number): string => {
    const base = "a".repeat(length - count);
    return count === 0 ? base : "a" + ".".repeat(count) + base.slice(1);
  };

  function exchangeCountFor(name: string): number {
    const rows = [user("q"), toolCallRow([call("c1", name)]), result("c1"), answer("final")];
    return selectTurnForm(turnOf(...rows), WITH_TOOLS).exchangeCount;
  }

  it.each(["obsidian.search", "web_search", "a", "a.b.c", "tool2.v2_x"])("accepts %s", (name) => {
    expect(exchangeCountFor(name)).toBe(1);
  });

  it.each([
    "",
    "Upper.case",
    "9starts.with.digit",
    "has-hyphen",
    "has space",
    "_leading",
    ".leading.dot",
    "emoji\u{1f600}",
    "line\nbreak",
    "\u{fc}nicode",
  ])("rejects %j", (name) => {
    expect(exchangeCountFor(name)).toBe(0);
  });

  it("accepts an encoded wire length of exactly the limit and rejects one more", () => {
    // Each dot becomes two characters, so the raw length is below the limit for a dotted name.
    const atLimit = dots(4, WIRE_LIMIT - 4);
    const overLimit = dots(5, WIRE_LIMIT - 4);

    expect(atLimit.length + 4).toBe(WIRE_LIMIT);
    expect(overLimit.length + 5).toBe(WIRE_LIMIT + 1);
    expect(exchangeCountFor(atLimit)).toBe(1);
    expect(exchangeCountFor(overLimit)).toBe(0);
  });

  it("accepts a plain name of exactly the limit and rejects one more", () => {
    expect(exchangeCountFor("a".repeat(WIRE_LIMIT))).toBe(1);
    expect(exchangeCountFor("a".repeat(WIRE_LIMIT + 1))).toBe(0);
  });

  it("rejects the whole exchange when only one of several calls is ill-named", () => {
    const rows = [
      user("q"),
      toolCallRow([call("a", "ok.tool"), call("b", "Bad Name")]),
      result("a"),
      result("b"),
      answer("final"),
    ];

    expect(selectTurnForm(turnOf(...rows), WITH_TOOLS).exchangeCount).toBe(0);
  });
});

describe("selectTurnForm: call id collisions", () => {
  const collidingTurn = () =>
    turnOf(user("q"), toolCallRow([call("dup")]), result("dup"), answer("final"));

  it("drops an exchange whose call id was already used by a newer included exchange", () => {
    const forms = selectTurnForm(collidingTurn(), {
      includeToolExchanges: true,
      usedCallIds: new Set(["dup"]),
    });

    expect(forms.full).toBeNull();
    expect(forms.incompleteExchangesDropped).toBe(1);
  });

  it("keeps the exchange when the used ids are different", () => {
    const forms = selectTurnForm(collidingTurn(), {
      includeToolExchanges: true,
      usedCallIds: new Set(["other"]),
    });

    expect(forms.exchangeCount).toBe(1);
  });

  it("drops the OLDER of two exchanges that share an id inside one turn", () => {
    const forms = selectTurnForm(
      turnOf(
        user("q"),
        toolCallRow([call("dup")]),
        result("dup", "old"),
        toolCallRow([call("dup")]),
        result("dup", "new"),
        answer("final"),
      ),
      WITH_TOOLS,
    );

    // The turn as a whole falls back to slim: all its exchanges must be valid for the full form.
    expect(forms.full).toBeNull();
    expect(forms.incompleteExchangesDropped).toBe(1);
  });

  it("does not mutate the used id set", () => {
    const used = new Set(["x"]);
    selectTurnForm(collidingTurn(), { includeToolExchanges: true, usedCallIds: used });

    expect([...used]).toEqual(["x"]);
  });
});
