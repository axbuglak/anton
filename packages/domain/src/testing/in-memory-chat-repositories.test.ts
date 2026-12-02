import { describe, expect, it } from "vitest";
import { userMessage } from "../messages.js";
import type { ChatRepositories } from "../repositories.js";
import { RepositoryError } from "../repository-errors.js";
import { createInMemoryChatRepositories } from "./in-memory-chat-repositories.js";

function createRepositories(): ChatRepositories {
  let counter = 0;
  return createInMemoryChatRepositories({
    clock: { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, counter)) },
    ids: {
      next: (prefix) => {
        counter += 1;
        return `${prefix}_${String(counter).padStart(4, "0")}`;
      },
    },
  });
}

describe("createInMemoryChatRepositories", () => {
  it("creates, appends, lists and finalizes a message", () => {
    const { conversations, messages } = createRepositories();
    const conversation = conversations.create({});
    const stored = messages.append({
      conversationId: conversation.id,
      message: userMessage("hello"),
      status: "streaming",
    });

    const result = messages.transitionStatus(conversation.id, stored.id, {
      expected: "streaming",
      next: "complete",
    });

    expect(stored.sequence).toBe(1);
    expect(result).toMatchObject({ outcome: "updated", message: { status: "complete" } });
    expect(messages.list(conversation.id, {}).items).toHaveLength(1);
    expect(conversations.get(conversation.id)?.updatedAt).toBe(stored.createdAt);
  });

  it("reports a stale transition without changing the message", () => {
    const { conversations, messages } = createRepositories();
    const conversation = conversations.create({});
    const stored = messages.append({
      conversationId: conversation.id,
      message: userMessage("hello"),
      status: "complete",
    });

    expect(
      messages.transitionStatus(conversation.id, stored.id, {
        expected: "streaming",
        next: "failed",
      }),
    ).toEqual({
      outcome: "stale",
      actualStatus: "complete",
    });
  });

  it("pages conversations with a cursor", () => {
    const { conversations } = createRepositories();
    conversations.create({});
    conversations.create({});

    const first = conversations.list({ limit: 1 });
    const second = conversations.list({ limit: 1, cursor: first.nextCursor ?? "" });

    expect(first.nextCursor).not.toBeNull();
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(second.nextCursor).toBeNull();
  });

  it("rejects a garbage cursor", () => {
    const { conversations } = createRepositories();

    expect(() => conversations.list({ cursor: "not a cursor" })).toThrow(
      expect.objectContaining({ code: "invalid_cursor" }),
    );
    expect(() => conversations.list({ cursor: "not a cursor" })).toThrow(RepositoryError);
  });
});
