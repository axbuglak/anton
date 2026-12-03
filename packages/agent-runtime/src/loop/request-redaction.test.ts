import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { Message, ToolCall } from "@anton/domain";
import { describe, expect, it, vi } from "vitest";
import { createRedactor } from "../context/redaction.js";
import { REDACTION_MARKER } from "../context/types.js";
import type { Redactor } from "../context/types.js";
import { succeededResult } from "../testing/in-memory-ports.js";
import {
  answerTurn,
  call,
  createLoopHarness,
  identityRedactor,
  toolCallsTurn,
} from "../testing/loop-harness.js";
import type { LoopOutcome } from "./types.js";

// Never a real key: a fake of the shape the built-in patterns know.
const FAKE_KEY = `sk-${"a".repeat(30)}`;
const SENTINEL = "SENTINEL-redactor-failure";
const MASK = "[MASKED]";

/** A local stand-in: masks exactly the planted key. The real redactor has its own tests. */
const maskFakeKey: Redactor = (text) => text.replaceAll(FAKE_KEY, MASK);

const RETRYABLE_FAILURE = {
  kind: "failed" as const,
  text: "",
  error: { code: "unavailable", message: "m", retryable: true } as const,
  producedOutput: false,
  usage: null,
};

function keyedCall(id: string): ToolCall {
  return { id, name: "test.echo", arguments: { text: FAKE_KEY, nested: { list: [FAKE_KEY] } } };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function expectFailedInternal(outcome: LoopOutcome): void {
  expect(outcome).toMatchObject({
    kind: "failed",
    cause: "internal",
    error: { code: "internal", retryable: false },
  });
}

describe("the loop redacts every outgoing request", () => {
  it("masks a planted key in the history, a tool-call argument and a tool result on every round", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([keyedCall("c1")]), answerTurn("done")],
      executorSteps: [(c) => succeededResult(c, `<frame>${FAKE_KEY}</frame>`)],
      input: { messages: [userMessage(`my key is ${FAKE_KEY}`)] },
      deps: { redactor: maskFakeKey },
    });

    expect((await h.run()).kind).toBe("completed");

    expect(h.turn.calls).toHaveLength(2);
    for (const { request } of h.turn.calls) {
      expect(JSON.stringify(request)).not.toContain(FAKE_KEY);
    }
    const second = h.turn.calls[1]?.request.messages;
    expect(second).toEqual([
      userMessage(`my key is ${MASK}`),
      assistantMessage("", [
        { id: "c1", name: "test.echo", arguments: { text: MASK, nested: { list: [MASK] } } },
      ]),
      toolResultMessage("c1", `<frame>${MASK}</frame>`, false),
    ]);
  });

  it("masks a retried request as well", async () => {
    const h = createLoopHarness({
      limits: { maxTransientRetries: 1 },
      deps: { redactor: maskFakeKey, schedule: (callback) => (callback(), () => undefined) },
      input: { messages: [userMessage(FAKE_KEY)] },
      turns: [RETRYABLE_FAILURE, answerTurn()],
    });

    expect((await h.run()).kind).toBe("completed");

    expect(h.turn.calls).toHaveLength(2);
    for (const { request } of h.turn.calls) {
      expect(request.messages).toEqual([userMessage(MASK)]);
    }
  });

  it("keeps the stored transcript, the events and the outcome as the model and tools produced them", async () => {
    const seen: string[] = [];
    const recordingRedactor: Redactor = (text) => {
      seen.push(text);
      return maskFakeKey(text);
    };
    const h = createLoopHarness({
      turns: [toolCallsTurn([keyedCall("c1")], FAKE_KEY), answerTurn(`final ${FAKE_KEY}`)],
      executorSteps: [(c) => succeededResult(c, FAKE_KEY)],
      input: { messages: [userMessage(FAKE_KEY)] },
      deps: { redactor: recordingRedactor },
    });

    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "completed", text: `final ${FAKE_KEY}` });
    expect(h.transcript.entries[0]).toMatchObject({
      kind: "round",
      text: FAKE_KEY,
      toolCalls: [keyedCall("c1")],
    });
    expect(h.transcript.entries[1]).toMatchObject({
      kind: "result",
      message: toolResultMessage("c1", FAKE_KEY, false),
    });
    // The in-loop transcript stays raw: the redactor saw the original user text on both rounds.
    expect(seen.filter((text) => text === FAKE_KEY).length).toBeGreaterThanOrEqual(3);
    expect(h.input.messages).toEqual([userMessage(FAKE_KEY)]);
  });

  it("does not mutate frozen input messages", async () => {
    const input = deepFreeze([userMessage(`k ${FAKE_KEY}`)] as Message[]);
    const h = createLoopHarness({
      turns: [toolCallsTurn([keyedCall("c1")]), answerTurn()],
      input: { messages: input },
      deps: { redactor: maskFakeKey },
    });

    expect((await h.run()).kind).toBe("completed");
    expect(input).toEqual([userMessage(`k ${FAKE_KEY}`)]);
  });

  it("sends the same messages as before when the redactor changes nothing", async () => {
    const history = [userMessage("hi"), assistantMessage("hello"), userMessage("now")];
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")], "t"), answerTurn()],
      input: { messages: history },
      deps: { redactor: identityRedactor },
    });

    await h.run();

    expect(h.turn.calls[0]?.request.messages).toEqual(history);
    expect(h.turn.calls[1]?.request.messages).toEqual([
      ...history,
      assistantMessage("t", [call("c1")]),
      toolResultMessage("c1", "ok", false),
    ]);
  });

  it("keeps a request without tools free of a `tools` key", async () => {
    const h = createLoopHarness({
      toolIds: [],
      turns: [answerTurn()],
      input: { messages: [userMessage("hi")] },
      deps: { redactor: maskFakeKey },
    });

    await h.run();

    expect(h.turn.calls[0]?.request).toStrictEqual({ messages: [userMessage("hi")] });
  });

  it("applies the real redactor end to end through a two-round tool run", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([keyedCall("c1")]), answerTurn()],
      executorSteps: [(c) => succeededResult(c, `<anton:tool-result>{"k":"${FAKE_KEY}"}`)],
      input: { messages: [userMessage(`key ${FAKE_KEY}`)] },
      deps: { redactor: createRedactor({ literals: [] }) },
    });

    expect((await h.run()).kind).toBe("completed");

    const wire = JSON.stringify(h.turn.calls.map((entry) => entry.request));
    expect(wire).not.toContain(FAKE_KEY);
    expect(wire).toContain(REDACTION_MARKER);
    const secondRound = h.turn.calls[1]?.request.messages;
    expect(secondRound?.[2]).toMatchObject({
      role: "tool",
      content: `<anton:tool-result>{"k":"${REDACTION_MARKER}"}`,
    });
  });
});

describe("the loop fails closed when redaction fails", () => {
  const throwingRedactor: Redactor = () => {
    throw new Error(`boom ${SENTINEL}`);
  };

  it("fails the run as internal and never calls the model", async () => {
    const h = createLoopHarness({
      turns: [answerTurn()],
      input: { messages: [userMessage(FAKE_KEY)] },
      deps: { redactor: throwingRedactor },
    });

    const outcome = await h.run();

    expectFailedInternal(outcome);
    expect(h.turn.calls).toHaveLength(0);
    expect(JSON.stringify(outcome)).not.toContain(SENTINEL);
    expect(JSON.stringify(h.logger.lines)).not.toContain(SENTINEL);
    expect(JSON.stringify(h.logger.lines)).not.toContain(FAKE_KEY);
    expect(h.logger.lines.some((line) => line.fields["errorClass"] === "Error")).toBe(true);
  });

  it("fails the run on a later round and sends no raw text", async () => {
    const failOnToolFrame = vi.fn<Redactor>((text) => {
      if (text.includes("POISON")) throw new Error(`boom ${SENTINEL}`);
      return text;
    });
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c1")]), answerTurn()],
      executorSteps: [(c) => succeededResult(c, "POISON")],
      deps: { redactor: failOnToolFrame },
    });

    const outcome = await h.run();

    expectFailedInternal(outcome);
    expect(h.turn.calls).toHaveLength(1);
    expect(JSON.stringify(h.logger.lines)).not.toContain(SENTINEL);
  });
});

describe("call ids of the history count as seen", () => {
  const history: Message[] = [
    userMessage("first"),
    assistantMessage("", [call("c_old")]),
    toolResultMessage("c_old", "ok", false),
    assistantMessage("answer"),
    userMessage("second"),
  ];

  it("fails a response that repeats a historic id as a malformed response", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c_old")], "words")],
      input: { messages: history },
    });

    const outcome = await h.run();

    expect(outcome).toMatchObject({
      kind: "failed",
      cause: "provider",
      error: { code: "malformed-response" },
    });
    expect(h.executor.calls).toHaveLength(0);
    expect(h.transcript.entries).toEqual([]);
  });

  it("accepts a fresh id, and the ordinals of the run still start at 1", async () => {
    const h = createLoopHarness({
      turns: [toolCallsTurn([call("c_new1"), call("c_new2")]), answerTurn()],
      input: { messages: history },
    });

    expect((await h.run()).kind).toBe("completed");

    expect(h.executor.calls.map((entry) => entry.scope.callOrdinal)).toEqual([1, 2]);
  });
});
