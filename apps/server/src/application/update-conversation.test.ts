import { createSqliteChatRepositories, migrateDatabase, openDatabase } from "@anton/database";
import type { ConversationRepository } from "@anton/domain";
import { RepositoryError } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../events/event-bus.test-support.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { updateConversation } from "./update-conversation.js";

function createConversations(): ConversationRepository {
  const database = openDatabase({ path: ":memory:" });
  migrateDatabase(database);
  return createSqliteChatRepositories(database, {
    clock: new ManualClock(),
    ids: createIdGenerator(),
  }).conversations;
}

function repositoryCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof RepositoryError) return error.code;
    throw error;
  }
  throw new Error("expected RepositoryError");
}

describe("updateConversation", () => {
  it("renames with a title only", () => {
    const conversations = createConversations();
    const { id } = conversations.create({ title: "Old" });

    const updated = updateConversation(conversations, id, { title: "New" });

    expect(updated.title).toBe("New");
    expect(updated.archivedAt).toBeNull();
  });

  it("archives and unarchives with archived only", () => {
    const conversations = createConversations();
    const { id } = conversations.create({ title: "Keep" });

    expect(updateConversation(conversations, id, { archived: true }).archivedAt).not.toBeNull();
    const restored = updateConversation(conversations, id, { archived: false });

    expect(restored.archivedAt).toBeNull();
    expect(restored.title).toBe("Keep");
  });

  it("applies both and returns the final state", () => {
    const conversations = createConversations();
    const { id } = conversations.create({ title: "Old" });

    const updated = updateConversation(conversations, id, { title: "New", archived: true });

    expect(updated).toEqual(conversations.get(id));
    expect(updated.title).toBe("New");
    expect(updated.archivedAt).not.toBeNull();
  });

  it("leaves the archive state alone when the title is invalid", () => {
    const conversations = createConversations();
    const { id } = conversations.create({ title: "Old" });

    expect(
      repositoryCode(() => updateConversation(conversations, id, { title: "  ", archived: true })),
    ).toBe("invalid_title");

    expect(conversations.get(id)).toMatchObject({ title: "Old", archivedAt: null });
  });

  it("rejects an unknown id", () => {
    const conversations = createConversations();

    expect(
      repositoryCode(() => updateConversation(conversations, "conv_unknown", { archived: true })),
    ).toBe("conversation_not_found");
  });

  it("keeps the first archive time when archiving twice", () => {
    const conversations = createConversations();
    const { id } = conversations.create({});

    const first = updateConversation(conversations, id, { archived: true });
    const second = updateConversation(conversations, id, { archived: true });

    expect(second.archivedAt).toBe(first.archivedAt);
  });
});
