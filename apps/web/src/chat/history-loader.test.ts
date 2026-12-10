import type { ListOptions } from "@anton/api-client";
import type { MessageDto, Page } from "@anton/shared";
import { describe, expect, it, vi } from "vitest";
import { messageDto } from "../testing/chat-fixtures.js";
import { TEST_CONVERSATION_ID } from "../testing/events.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { chatReducer, initialChatState } from "./chat-reducer.js";
import { HISTORY_PAGE_LIMIT, MAX_HISTORY_PAGES, MAX_RENDERED_MESSAGES } from "./limits.js";
import { loadHistory } from "./history-loader.js";

function numberedMessages(count: number, offset = 0): MessageDto[] {
  return Array.from({ length: count }, (_unused, index) =>
    messageDto({ id: `msg_${String(offset + index)}`, sequence: offset + index + 1 }),
  );
}

function clientWithPages(pages: readonly Page<MessageDto>[]) {
  const listMessages = vi.fn((_id: string, options?: ListOptions) => {
    const index = options?.cursor === undefined ? 0 : Number(options.cursor);
    const page = pages[index];
    if (page === undefined) throw new Error("no such page");
    return Promise.resolve(page);
  });
  return { listMessages, api: createFakeApiClient(undefined, { listMessages }) };
}

describe("loadHistory", () => {
  it("maps messages with the server id as the key", async () => {
    const { api } = clientWithPages([
      {
        items: [messageDto({ id: "msg_1", role: "assistant", status: "failed", text: "Partial" })],
        nextCursor: null,
      },
    ]);

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(history).toEqual({
      messages: [
        { key: "msg_1", id: "msg_1", role: "assistant", status: "failed", text: "Partial" },
      ],
      trimmed: false,
    });
  });

  it("walks the cursor chain in order with the page limit", async () => {
    const { api, listMessages } = clientWithPages([
      { items: numberedMessages(2), nextCursor: "1" },
      { items: numberedMessages(2, 2), nextCursor: "2" },
      { items: numberedMessages(1, 4), nextCursor: null },
    ]);

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(history.messages.map((message) => message.id)).toEqual([
      "msg_0",
      "msg_1",
      "msg_2",
      "msg_3",
      "msg_4",
    ]);
    expect(history.trimmed).toBe(false);
    expect(listMessages.mock.calls.map(([, options]) => options?.cursor)).toEqual([
      undefined,
      "1",
      "2",
    ]);
    expect(listMessages.mock.calls[0]?.[1]?.limit).toBe(HISTORY_PAGE_LIMIT);
  });

  it("keeps only user and assistant messages", async () => {
    const { api } = clientWithPages([
      {
        items: [
          messageDto({ id: "msg_s", role: "system" }),
          messageDto({ id: "msg_u", role: "user" }),
          messageDto({ id: "msg_t", role: "tool" }),
          messageDto({ id: "msg_a", role: "assistant" }),
        ],
        nextCursor: null,
      },
    ]);

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(history.messages.map((message) => message.id)).toEqual(["msg_u", "msg_a"]);
  });

  describe("tool transcripts", () => {
    const transcript = (): MessageDto[] => [
      messageDto({ id: "msg_u", role: "user", text: "What is 2+2?" }),
      messageDto({ id: "msg_a1", role: "assistant", status: "complete", text: "" }),
      messageDto({ id: "msg_t", role: "tool", status: "complete", text: "4" }),
      messageDto({ id: "msg_a2", role: "assistant", status: "complete", text: "It is 4." }),
    ];

    it("drops the tool row and the assistant row that only carried tool calls", async () => {
      const { api } = clientWithPages([{ items: transcript(), nextCursor: null }]);

      const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

      expect(history.messages.map((message) => [message.id, message.text])).toEqual([
        ["msg_u", "What is 2+2?"],
        ["msg_a2", "It is 4."],
      ]);
      expect(history.trimmed).toBe(false);
    });

    it("keeps a tool round that also had text", async () => {
      const items = [
        messageDto({ id: "msg_u", role: "user" }),
        messageDto({ id: "msg_a1", role: "assistant", text: "Let me check." }),
        messageDto({ id: "msg_t", role: "tool", text: "4" }),
        messageDto({ id: "msg_a2", role: "assistant", text: "It is 4." }),
      ];
      const { api } = clientWithPages([{ items, nextCursor: null }]);

      const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

      expect(history.messages.map((message) => message.id)).toEqual(["msg_u", "msg_a1", "msg_a2"]);
    });

    it.each(["streaming", "failed", "cancelled"] as const)(
      "keeps an empty assistant row that is %s, because it shows the state of the run",
      async (status) => {
        const items = [
          messageDto({ id: "msg_u", role: "user" }),
          messageDto({ id: "msg_a", role: "assistant", status, text: "" }),
        ];
        const { api } = clientWithPages([{ items, nextCursor: null }]);

        const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

        expect(history.messages.map((message) => [message.id, message.status])).toEqual([
          ["msg_u", "complete"],
          ["msg_a", status],
        ]);
      },
    );

    it("drops the rows across a page boundary and counts only what is shown", async () => {
      const { api } = clientWithPages([
        { items: transcript().slice(0, 2), nextCursor: "1" },
        { items: transcript().slice(2), nextCursor: null },
      ]);

      const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

      expect(history.messages.map((message) => message.id)).toEqual(["msg_u", "msg_a2"]);
    });

    it("does not let reattach mark a settled tool round as streaming", async () => {
      const { api } = clientWithPages([{ items: transcript(), nextCursor: null }]);
      const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

      const state = chatReducer(
        chatReducer(initialChatState, { type: "historyLoaded", ...history }),
        { type: "runAccepted", runId: "run_TEST1" },
      );

      // Only the last answer of the turn is cleared for the replay. The empty tool round is gone,
      // so no bubble is left stuck on "Answering...".
      expect(state.messages.map((message) => [message.id, message.status])).toEqual([
        ["msg_u", "complete"],
        ["msg_a2", "streaming"],
      ]);
    });
  });

  it("keeps the newest messages and reports the cut", async () => {
    const total = MAX_RENDERED_MESSAGES + 3;
    const { api } = clientWithPages([{ items: numberedMessages(total), nextCursor: null }]);

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(history.trimmed).toBe(true);
    expect(history.messages).toHaveLength(MAX_RENDERED_MESSAGES);
    expect(history.messages[0]?.id).toBe("msg_3");
    expect(history.messages.at(-1)?.id).toBe(`msg_${String(total - 1)}`);
  });

  it("stops at the page cap even when the cursor chain goes on", async () => {
    const listMessages = vi.fn((_id: string, options?: ListOptions) =>
      Promise.resolve({
        items: [messageDto({ id: `msg_${options?.cursor ?? "0"}` })],
        nextCursor: String(Number(options?.cursor ?? "0") + 1),
      }),
    );
    const api = createFakeApiClient(undefined, { listMessages });

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(listMessages).toHaveBeenCalledTimes(MAX_HISTORY_PAGES);
    expect(history.trimmed).toBe(true);
  });

  it("does not report a cut when the last allowed page is also the last page", async () => {
    const listMessages = vi.fn((_id: string, options?: ListOptions) => {
      const index = Number(options?.cursor ?? "0");
      return Promise.resolve({
        items: [messageDto({ id: `msg_${String(index)}` })],
        nextCursor: index + 1 === MAX_HISTORY_PAGES ? null : String(index + 1),
      });
    });
    const api = createFakeApiClient(undefined, { listMessages });

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(history.trimmed).toBe(false);
    expect(history.messages).toHaveLength(MAX_HISTORY_PAGES);
  });

  it("rejects with the abort reason when aborted mid-walk", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const listMessages = vi.fn(() => {
      controller.abort(reason);
      return Promise.resolve({ items: numberedMessages(1), nextCursor: "1" });
    });
    const api = createFakeApiClient(undefined, { listMessages });

    await expect(loadHistory(api, TEST_CONVERSATION_ID, controller.signal)).rejects.toBe(reason);
    expect(listMessages).toHaveBeenCalledTimes(1);
  });

  it("does not call the API when already aborted", async () => {
    const listMessages = vi.fn();
    const api = createFakeApiClient(undefined, { listMessages });
    const controller = new AbortController();
    controller.abort();

    await expect(loadHistory(api, TEST_CONVERSATION_ID, controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(listMessages).not.toHaveBeenCalled();
  });

  it("stops with trimmed set when the next cursor equals the current one", async () => {
    const listMessages = vi.fn((_id: string, options?: ListOptions) => {
      const index = Number(options?.cursor ?? "0");
      return Promise.resolve({
        items: [messageDto({ id: `msg_${String(index)}` })],
        nextCursor: "1",
      });
    });
    const api = createFakeApiClient(undefined, { listMessages });

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(listMessages).toHaveBeenCalledTimes(2);
    expect(history.trimmed).toBe(true);
    expect(history.messages.map((message) => message.id)).toEqual(["msg_0", "msg_1"]);
  });

  it("stops with trimmed set when a cursor comes round again", async () => {
    const cursors = ["a", "b", "a"];
    const listMessages = vi.fn((_id: string, options?: ListOptions) => {
      const index = options?.cursor === undefined ? 0 : cursors.indexOf(options.cursor) + 1;
      return Promise.resolve({
        items: [messageDto({ id: `msg_${String(index)}` })],
        nextCursor: cursors[index] ?? "a",
      });
    });
    const api = createFakeApiClient(undefined, { listMessages });

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(listMessages.mock.calls.length).toBeLessThan(MAX_HISTORY_PAGES);
    expect(history.trimmed).toBe(true);
  });

  it("never returns two messages with the same id", async () => {
    const { api, listMessages } = clientWithPages([
      { items: numberedMessages(2), nextCursor: "1" },
      { items: numberedMessages(2, 1), nextCursor: "2" },
      { items: numberedMessages(2, 3), nextCursor: null },
    ]);

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(history.messages.map((message) => message.id)).toEqual(["msg_0", "msg_1", "msg_2"]);
    expect(history.trimmed).toBe(true);
    expect(listMessages).toHaveBeenCalledTimes(2);
  });

  it("keeps the last loaded messages when the page cap and the render cap both cut", async () => {
    const perPage = 11;
    const listMessages = vi.fn((_id: string, options?: ListOptions) => {
      const index = Number(options?.cursor ?? "0");
      return Promise.resolve({
        items: numberedMessages(perPage, index * perPage),
        nextCursor: String(index + 1),
      });
    });
    const api = createFakeApiClient(undefined, { listMessages });

    const history = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    const loaded = MAX_HISTORY_PAGES * perPage;
    expect(history.trimmed).toBe(true);
    expect(history.messages).toHaveLength(MAX_RENDERED_MESSAGES);
    expect(history.messages.at(-1)?.id).toBe(`msg_${String(loaded - 1)}`);
    expect(history.messages[0]?.id).toBe(`msg_${String(loaded - MAX_RENDERED_MESSAGES)}`);
  });
});

describe("loadHistory with tool activity", () => {
  const HOSTILE = '<img src=x onerror="alert(1)"> **x**';

  function toolTurn(): MessageDto[] {
    return [
      messageDto({ id: "msg_u", sequence: 1, role: "user", text: "time?" }),
      messageDto({
        id: "msg_a1",
        sequence: 2,
        role: "assistant",
        text: "",
        toolCalls: [
          { id: "pc_1", toolName: "system.get_time", argumentsPreview: "{}" },
          { id: "pc_2", toolName: null, argumentsPreview: '{"x":1}' },
          { id: "pc_3", toolName: "system.echo", argumentsPreview: "{}" },
        ],
      }),
      messageDto({
        id: "msg_t1",
        sequence: 3,
        role: "tool",
        text: "",
        toolResult: { toolCallId: "pc_1", status: "succeeded", durationMs: 4, preview: HOSTILE },
      }),
      messageDto({
        id: "msg_t2",
        sequence: 4,
        role: "tool",
        text: "",
        toolResult: { toolCallId: "pc_2", status: "rejected", durationMs: null, preview: "no" },
      }),
      messageDto({ id: "msg_a2", sequence: 5, role: "assistant", text: "It is noon." }),
    ];
  }

  it("shows a tool round as activity on its assistant row and hides the tool rows", async () => {
    const { api } = clientWithPages([{ items: toolTurn(), nextCursor: null }]);

    const { messages } = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(messages.map((message) => message.key)).toEqual(["msg_u", "msg_a1", "msg_a2"]);
    expect(messages[1]?.toolCalls).toEqual([
      {
        key: "pc_1",
        toolName: "system.get_time",
        status: "done",
        durationMs: 4,
        argumentsPreview: "{}",
        resultPreview: HOSTILE,
      },
      expect.objectContaining({ key: "pc_2", toolName: null, status: "rejected" }),
      // No stored result: the call never finished.
      expect.objectContaining({ key: "pc_3", status: "failed", resultPreview: null }),
    ]);
  });

  it("joins a result that sits on a later page than its call", async () => {
    const rows = toolTurn();
    const { api } = clientWithPages([
      { items: rows.slice(0, 2), nextCursor: "1" },
      { items: rows.slice(2), nextCursor: null },
    ]);

    const { messages } = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(messages[1]?.toolCalls?.[0]?.status).toBe("done");
  });

  it("joins a result to the nearest preceding assistant row when a call id repeats across turns", async () => {
    const call = { id: "call_1", toolName: "system.echo", argumentsPreview: "{}" };
    const rows = [
      messageDto({ id: "msg_a1", sequence: 1, role: "assistant", text: "", toolCalls: [call] }),
      messageDto({
        id: "msg_t1",
        sequence: 2,
        role: "tool",
        text: "",
        toolResult: { toolCallId: "call_1", status: "succeeded", durationMs: 1, preview: "first" },
      }),
      messageDto({ id: "msg_a2", sequence: 3, role: "assistant", text: "", toolCalls: [call] }),
      messageDto({
        id: "msg_t2",
        sequence: 4,
        role: "tool",
        text: "",
        toolResult: { toolCallId: "call_1", status: "failed", durationMs: 2, preview: "second" },
      }),
    ];
    const { api } = clientWithPages([{ items: rows, nextCursor: null }]);

    const { messages } = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(messages.map((m) => m.toolCalls?.[0]?.resultPreview)).toEqual(["first", "second"]);
    expect(messages.map((m) => m.toolCalls?.[0]?.status)).toEqual(["done", "failed"]);
  });
});

describe("loadHistory of a run paused for approval", () => {
  const call = { id: "call_1", toolName: "obsidian.create", argumentsPreview: null };
  const pages = [
    {
      items: [
        messageDto({ id: "msg_u", sequence: 1, role: "user", text: "save it" }),
        messageDto({ id: "msg_a", sequence: 2, role: "assistant", text: "", toolCalls: [call] }),
      ],
      nextCursor: null,
    },
  ];

  it("shows the call without a result as waiting while its run is paused", async () => {
    const { api } = clientWithPages(pages);

    const { messages } = await loadHistory(
      api,
      TEST_CONVERSATION_ID,
      new AbortController().signal,
      {
        pausedRun: true,
      },
    );

    expect(messages[1]?.toolCalls?.[0]?.status).toBe("waiting");
  });

  it("still reads a call without a result as failed when the run is not paused", async () => {
    const { api } = clientWithPages(pages);

    const { messages } = await loadHistory(api, TEST_CONVERSATION_ID, new AbortController().signal);

    expect(messages[1]?.toolCalls?.[0]?.status).toBe("failed");
  });
});
