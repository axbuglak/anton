import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { Message, StoredMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { rebuildRun } from "./resume-state.js";

function row(
  sequence: number,
  message: Message,
  status: StoredMessage["status"] = "complete",
  metadata: StoredMessage["providerMetadata"] = null,
): StoredMessage {
  return {
    id: `msg_${String(sequence).padStart(3, "0")}`,
    conversationId: "conv_1",
    sequence,
    message,
    status,
    providerMetadata: metadata,
    createdAt: "2026-12-09T10:00:00.000Z",
  };
}

const CALL_A = { id: "call_a", name: "obsidian.create", arguments: { title: "a" } };
const CALL_B = { id: "call_b", name: "system.get_time", arguments: {} };

describe("rebuildRun", () => {
  it("finds the paused round and the calls without a stored result", () => {
    const rows = [
      row(1, userMessage("hi")),
      row(2, assistantMessage("", [CALL_A, CALL_B]), "complete", {
        usage: { inputTokens: 5, outputTokens: 2 },
      }),
    ];

    const rebuilt = rebuildRun(rows, "msg_001");

    expect(rebuilt?.resume).toMatchObject({
      roundMessageId: "msg_002",
      roundsDone: 0,
      executionsRecorded: 0,
      usage: { inputTokens: 5, outputTokens: 2 },
    });
    expect(rebuilt?.resume.pendingCalls.map((call) => call.id)).toEqual(["call_a", "call_b"]);
    expect(rebuilt?.history.map((entry) => entry.id)).toEqual(["msg_001"]);
  });

  it("counts earlier rounds and stored results, and skips answered calls", () => {
    const first = { id: "call_0", name: "system.get_time", arguments: {} };
    const rows = [
      row(1, userMessage("hi")),
      row(2, assistantMessage("", [first]), "complete", {
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.5 },
      }),
      row(3, toolResultMessage("call_0", "ok")),
      row(4, assistantMessage("", [CALL_A, CALL_B]), "complete", {
        usage: { inputTokens: 2, outputTokens: 3, costUsd: 0.25 },
      }),
      row(5, toolResultMessage("call_a", "done")),
    ];

    const rebuilt = rebuildRun(rows, "msg_001");

    expect(rebuilt?.resume.roundsDone).toBe(1);
    expect(rebuilt?.resume.executionsRecorded).toBe(2);
    expect(rebuilt?.resume.pendingCalls.map((call) => call.id)).toEqual(["call_b"]);
    expect(rebuilt?.resume.usage).toEqual({ inputTokens: 3, outputTokens: 4, costUsd: 0.75 });
  });

  it("reports no usage when the provider reported none (never an invented zero)", () => {
    const rows = [row(1, userMessage("hi")), row(2, assistantMessage("", [CALL_A]))];
    expect(rebuildRun(rows, "msg_001")?.resume.usage).toBeNull();
  });

  it.each([
    ["the user message is not in the rows", [row(1, userMessage("hi"))], "msg_999"],
    [
      "there is no tool round",
      [row(1, userMessage("hi")), row(2, assistantMessage("hello"))],
      "msg_001",
    ],
    [
      "every call already has a result",
      [
        row(1, userMessage("hi")),
        row(2, assistantMessage("", [CALL_A])),
        row(3, toolResultMessage("call_a", "ok")),
      ],
      "msg_001",
    ],
    [
      "the round message is not complete",
      [row(1, userMessage("hi")), row(2, assistantMessage("", [CALL_A]), "streaming")],
      "msg_001",
    ],
  ])("returns nothing when %s (the caller fails closed)", (_name, rows, userId) => {
    expect(rebuildRun(rows, userId)).toBeUndefined();
  });
});
