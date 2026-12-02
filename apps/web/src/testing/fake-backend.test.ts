import { ApiError } from "@anton/api-client";
import { beforeEach, describe, expect, it } from "vitest";
import { resetEventSeq, runCompleted, runStarted, TEST_RUN_ID } from "./events.js";
import { createFakeBackend } from "./fake-backend.js";

beforeEach(resetEventSeq);

const ID = "conv_ALPHA1";

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof ApiError ? error.code : "not an ApiError";
  }
}

describe("fake backend titles", () => {
  it("creates a conversation titled New conversation", async () => {
    const backend = createFakeBackend();

    const created = await backend.client.createConversation();

    expect(created.title).toBe("New conversation");
  });

  it("titles the first message with the server's semantics", async () => {
    const backend = createFakeBackend();
    const { id } = await backend.client.createConversation();

    await backend.client.sendMessage(id, "  Plan\n\tmy   ​week  ");

    expect(backend.serverTitle(id)).toBe("Plan my week");
  });

  it("cuts at 60 code points with an ellipsis", async () => {
    const backend = createFakeBackend();
    const { id } = await backend.client.createConversation();

    await backend.client.sendMessage(id, "😀".repeat(70));

    expect(backend.serverTitle(id)).toBe(`${"😀".repeat(60)}…`);
  });

  it("keeps the default title when no visible character is left", async () => {
    const backend = createFakeBackend();
    const { id } = await backend.client.createConversation();

    await backend.client.sendMessage(id, "​‮ ⠀ㅤ");

    expect(backend.serverTitle(id)).toBe("New conversation");
  });

  it("titles only the first message and only a default title", async () => {
    const backend = createFakeBackend([
      { id: ID, title: "Mine", messages: [] },
      { id: "conv_BETA1", title: "New conversation", messages: ["old", "reply"] },
    ]);

    await backend.client.sendMessage(ID, "Hello there");
    await backend.client.sendMessage("conv_BETA1", "Another");

    expect(backend.serverTitle(ID)).toBe("Mine");
    expect(backend.serverTitle("conv_BETA1")).toBe("New conversation");
  });
});

describe("fake backend sending", () => {
  it("answers 409 conversation_archived for an archived conversation", async () => {
    const backend = createFakeBackend([{ id: ID, title: "A" }]);
    await backend.client.updateConversation(ID, { archived: true });

    expect(await codeOf(backend.client.sendMessage(ID, "hi"))).toBe("conversation_archived");
  });

  it("answers 409 conversation_busy while a run is active and frees it on a terminal event", async () => {
    const backend = createFakeBackend([{ id: ID, title: "A" }]);
    await backend.client.sendMessage(ID, "hi");

    expect(await codeOf(backend.client.sendMessage(ID, "again"))).toBe("conversation_busy");
    expect((await backend.client.getConversation(ID)).activeRunId).toBe(TEST_RUN_ID);

    backend.run.push(runStarted({ conversationId: ID }));
    backend.run.push(runCompleted({ conversationId: ID }));

    expect((await backend.client.getConversation(ID)).activeRunId).toBeNull();
    expect(await codeOf(backend.client.sendMessage(ID, "again"))).toBeNull();
  });
});

describe("fake backend renaming", () => {
  it("trims the title", async () => {
    const backend = createFakeBackend([{ id: ID, title: "A" }]);

    const updated = await backend.client.updateConversation(ID, { title: "  Renamed  " });

    expect(updated.title).toBe("Renamed");
  });

  it.each([
    ["blank", "   ", "invalid_title"],
    ["with a control character", "a\u0007b", "invalid_title"],
    ["with a line separator", "a b", "invalid_title"],
    ["too long", "x".repeat(201), "validation_failed"],
  ])("rejects a title that is %s", async (_name, title, code) => {
    const backend = createFakeBackend([{ id: ID, title: "A" }]);

    expect(await codeOf(backend.client.updateConversation(ID, { title }))).toBe(code);
    expect(backend.serverTitle(ID)).toBe("A");
  });
});

describe("fake backend paging", () => {
  const seed = Array.from({ length: 35 }, (_, index) => ({
    id: `conv_C${String(index).padStart(3, "0")}`,
    title: `Chat ${String(index)}`,
  }));

  it("honours the limit with a keyset cursor, newest first", async () => {
    const backend = createFakeBackend(seed);

    const first = await backend.client.listConversations({ limit: 30 });
    expect(first.items).toHaveLength(30);
    expect(first.items[0]?.title).toBe("Chat 34");
    expect(first.nextCursor).not.toBeNull();

    const second = await backend.client.listConversations({
      limit: 30,
      cursor: first.nextCursor ?? "",
    });
    expect(second.items.map((item) => item.title)).toEqual([
      "Chat 4",
      "Chat 3",
      "Chat 2",
      "Chat 1",
      "Chat 0",
    ]);
    expect(second.nextCursor).toBeNull();
  });

  it("ends the list exactly when the last page is full", async () => {
    const backend = createFakeBackend(seed.slice(0, 30));

    const page = await backend.client.listConversations({ limit: 30 });

    expect(page.nextCursor).toBeNull();
  });

  it("does not repeat or skip an item when a row is archived between pages", async () => {
    const backend = createFakeBackend(seed);
    const first = await backend.client.listConversations({ limit: 30 });
    await backend.client.updateConversation(first.items[0]?.id ?? "", { archived: true });

    const second = await backend.client.listConversations({
      limit: 30,
      cursor: first.nextCursor ?? "",
    });

    expect(second.items).toHaveLength(5);
  });

  it("rejects a malformed cursor", async () => {
    const backend = createFakeBackend(seed);

    expect(await codeOf(backend.client.listConversations({ cursor: "garbage" }))).toBe(
      "invalid_cursor",
    );
  });

  it("orders a tie of updatedAt by id, descending", async () => {
    const backend = createFakeBackend([
      { id: "conv_A", title: "A" },
      { id: "conv_B", title: "B" },
    ]);

    const page = await backend.client.listConversations();

    expect(page.items.map((item) => item.id)).toEqual(["conv_B", "conv_A"]);
  });
});
