import {
  assistantMessage,
  systemMessage,
  toolResultMessage,
  userMessage,
  type Message,
  type MessageStatus,
  type StoredMessage,
} from "@anton/domain";
import { describe, expect, it } from "vitest";
import { buildHistory } from "./history-window.js";

function row(
  sequence: number,
  message: Message,
  status: MessageStatus = "complete",
): StoredMessage {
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

function user(sequence: number, text = "u" + String(sequence)): StoredMessage {
  return row(sequence, userMessage(text));
}

function assistant(
  sequence: number,
  status: MessageStatus = "complete",
  text = "a" + String(sequence),
): StoredMessage {
  return row(sequence, assistantMessage(text), status);
}

function texts(messages: readonly Message[]): string[] {
  return messages.map((message) => {
    if (message.role === "system" || message.role === "tool") {
      return message.content;
    }
    return message.content.map((part) => (part.type === "text" ? part.text : "<image>")).join("");
  });
}

describe("buildHistory", () => {
  it("returns [] for empty input", () => {
    expect(buildHistory([])).toEqual([]);
  });

  it("returns [] when there is no user message", () => {
    expect(buildHistory([assistant(1), assistant(2)])).toEqual([]);
  });

  it("keeps a plain alternating conversation in order", () => {
    const history = buildHistory([user(1), assistant(2), user(3)]);

    expect(texts(history)).toEqual(["u1", "a2", "u3"]);
  });

  it("drops complete assistant rows without text, which old runs could leave", () => {
    const history = buildHistory([user(1), assistant(2, "complete", ""), user(3)]);

    expect(texts(history)).toEqual(["u1", "u3"]);
  });

  it.each(["streaming", "failed", "cancelled"] as const)("drops %s assistant rows", (status) => {
    const history = buildHistory([user(1), assistant(2, status), user(3)]);

    expect(texts(history)).toEqual(["u1", "u3"]);
  });

  it("keeps user rows of any status and does not merge consecutive user messages", () => {
    const history = buildHistory([
      row(1, userMessage("u1"), "failed"),
      row(2, userMessage("u2"), "cancelled"),
      user(3),
    ]);

    expect(texts(history)).toEqual(["u1", "u2", "u3"]);
  });

  it("drops system and tool rows", () => {
    const history = buildHistory([
      row(1, systemMessage("sys")),
      user(2),
      row(3, toolResultMessage("call_1", "result")),
      assistant(4),
    ]);

    expect(texts(history)).toEqual(["u2", "a4"]);
  });

  it("keeps the newest N eligible rows, counted after filtering", () => {
    const history = buildHistory(
      [user(1), assistant(2), user(3), assistant(4, "failed"), user(5), assistant(6)],
      { maxMessages: 3 },
    );

    expect(texts(history)).toEqual(["u3", "u5", "a6"]);
  });

  it("starts with a user message after the window cuts an assistant off", () => {
    const history = buildHistory([user(1), assistant(2), user(3), assistant(4)], {
      maxMessages: 3,
    });

    expect(texts(history)).toEqual(["u3", "a4"]);
  });

  it("drops leading assistant messages", () => {
    const history = buildHistory([assistant(1), assistant(2), user(3)]);

    expect(texts(history)).toEqual(["u3"]);
  });

  it("applies the default window of 40 messages", () => {
    const rows = Array.from({ length: 60 }, (_, index) =>
      index % 2 === 0 ? user(index + 1) : assistant(index + 1),
    );
    const history = buildHistory(rows);

    expect(history).toHaveLength(40);
    expect(texts(history)[0]).toBe("u21");
    expect(texts(history).at(-1)).toBe("a60");
  });

  it("trims the oldest messages once the character cap is reached", () => {
    const rows = [user(1, "aaaa"), assistant(2, "complete", "bbbb"), user(3, "cccc")];

    expect(texts(buildHistory(rows, { maxCharacters: 12 }))).toEqual(["aaaa", "bbbb", "cccc"]);
    expect(texts(buildHistory(rows, { maxCharacters: 11 }))).toEqual(["cccc"]);
  });

  it("keeps the newest message even when it alone is over the cap", () => {
    const rows = [user(1, "short"), assistant(2, "complete", "reply"), user(3, "x".repeat(100))];
    const history = buildHistory(rows, { maxCharacters: 10 });

    expect(texts(history)).toEqual(["x".repeat(100)]);
  });

  it("drops a leading assistant that the character cap exposes", () => {
    const rows = [user(1, "q".repeat(50)), assistant(2, "complete", "ab"), user(3, "cd")];
    const history = buildHistory(rows, { maxCharacters: 6 });

    expect(texts(history)).toEqual(["cd"]);
  });

  it("returns [] when the only kept messages are assistant rows", () => {
    expect(buildHistory([assistant(1)], { maxCharacters: 0 })).toEqual([]);
  });

  it("counts text parts only, not image parts", () => {
    const withImage: Message = {
      role: "user",
      content: [
        { type: "image", reference: "img_1", mediaType: "image/png" },
        { type: "text", text: "abc" },
      ],
    };
    const history = buildHistory([row(1, withImage), assistant(2, "complete", "dd")], {
      maxCharacters: 5,
    });

    expect(history).toHaveLength(2);
  });

  it("leaves a whole tool exchange out and keeps the final answer of that run", () => {
    const toolCall = { id: "c", name: "test.echo", arguments: {} };
    const history = buildHistory([
      user(1, "question"),
      row(2, assistantMessage("let me check", [toolCall])),
      row(3, toolResultMessage("c", "framed result")),
      row(4, assistantMessage("the answer")),
      user(5, "follow-up"),
    ]);

    expect(texts(history)).toEqual(["question", "the answer", "follow-up"]);
  });

  it("leaves out an assistant row that only requested tools", () => {
    const history = buildHistory([
      user(1),
      row(2, assistantMessage("", [{ id: "c", name: "t", arguments: {} }])),
      user(3),
    ]);

    expect(texts(history)).toEqual(["u1", "u3"]);
  });

  it("returns the stored message objects and does not mutate the input", () => {
    const rows = [user(1), assistant(2), user(3)];
    const snapshot = structuredClone(rows);
    const history = buildHistory(rows, { maxMessages: 2 });

    expect(history[0]).toBe(rows[2]?.message ?? null);
    expect(rows).toEqual(snapshot);
  });
});
