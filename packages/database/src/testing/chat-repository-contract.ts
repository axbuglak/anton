import {
  MAX_JSON_DEPTH,
  MAX_MESSAGE_JSON_LENGTH,
  MAX_METADATA_JSON_LENGTH,
  RepositoryError,
  systemMessage,
  toolResultMessage,
  userMessage,
  type ChatRepositories,
  type ChatRepositoryDeps,
  type Clock,
  type Conversation,
  type IdGenerator,
  type IdPrefix,
  type JsonObject,
  type Message,
  type MessageStatus,
  type Page,
  type PageRequest,
  type RepositoryErrorCode,
  type StatusTransitionResult,
  type StoredMessage,
} from "@anton/domain";
import { describe, expect, it } from "vitest";

const START_TIME = "2026-01-01T00:00:00.000Z";
const ONE_SECOND_MS = 1000;
const MAX_WALK_PAGES = 20;
const ID_DIGITS = 6;
const MAX_TITLE = 200;

export interface TestClock extends Clock {
  tick(milliseconds?: number): void;
  set(iso: string): void;
}

// Counter ids are zero-padded so their text order equals their creation order,
// like ULIDs created in sequence, and they still satisfy the id-shape rules.
export function createTestIds(): IdGenerator {
  const counters: Record<IdPrefix, number> = {
    conv: 0,
    msg: 0,
    run: 0,
    exec: 0,
    mem: 0,
    apr: 0,
    aud: 0,
    ses: 0,
    job: 0,
    jat: 0,
    sch: 0,
    ntf: 0,
    psb: 0,
  };
  return {
    next(prefix) {
      counters[prefix] += 1;
      return `${prefix}_${String(counters[prefix]).padStart(ID_DIGITS, "0")}`;
    },
  };
}

export function createTestClock(): TestClock {
  let current = new Date(START_TIME).getTime();
  return {
    now: () => new Date(current),
    tick(milliseconds = ONE_SECOND_MS) {
      current += milliseconds;
    },
    set(iso) {
      current = new Date(iso).getTime();
    },
  };
}

interface Fixture {
  readonly repos: ChatRepositories;
  readonly clock: TestClock;
}

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectCode(action: () => unknown, code: RepositoryErrorCode): void {
  const error = errorOf(action);
  expect(error).toBeInstanceOf(RepositoryError);
  expect(error).toMatchObject({ code });
}

function walkPages<T>(fetch: (cursor: string | undefined) => Page<T>): Page<T>[] {
  const pages: Page<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = fetch(cursor);
    pages.push(page);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined && pages.length < MAX_WALK_PAGES);
  return pages;
}

// `exactOptionalPropertyTypes` forbids an explicit `cursor: undefined`.
function pageRequest(limit: number, cursor: string | undefined): PageRequest {
  return cursor === undefined ? { limit } : { limit, cursor };
}

function allItems<T>(pages: readonly Page<T>[]): T[] {
  return pages.flatMap((page) => [...page.items]);
}

function oversizedSystemMessage(): Message {
  return systemMessage("x".repeat(MAX_MESSAGE_JSON_LENGTH));
}

const HOSTILE = "SECRET-contract-marker";

// The messages below carry values the domain types forbid. They stand in for
// callers that cross a JS boundary, so the casts are the point of the tests.
function castStatus(value: string): MessageStatus {
  return value as MessageStatus;
}

function nestedJson(levels: number): JsonObject {
  let value: JsonObject = {};
  for (let level = 1; level < levels; level += 1) {
    value = { child: value };
  }
  return value;
}

// An assistant message nests three levels (message, toolCalls array, call)
// before the arguments object, which is the first level `nestedJson` counts.
const ASSISTANT_ENVELOPE_DEPTH = 3;

function assistantWithTotalDepth(totalDepth: number): Message {
  return {
    role: "assistant",
    content: [],
    toolCalls: [
      {
        id: "call_1",
        name: "tool",
        arguments: nestedJson(totalDepth - ASSISTANT_ENVELOPE_DEPTH),
      },
    ],
  };
}

function emptyAssistant(): Message {
  return { role: "assistant", content: [], toolCalls: [] };
}

function appendInput(conversationId: string, message: Message, status: MessageStatus = "complete") {
  return { conversationId, message, status };
}

// Values a caller can only produce by casting or with plain JS objects that
// break JSON rules. None of them may escape as a raw runtime error.
function hostileMessages(): readonly (readonly [string, unknown])[] {
  const cyclic: Record<string, unknown> = { role: "system" };
  cyclic["content"] = cyclic;
  return [
    ["a cyclic object", cyclic],
    [
      "a BigInt in the arguments",
      {
        role: "assistant",
        content: [],
        toolCalls: [{ id: "call_1", name: "tool", arguments: { n: 1n } }],
      },
    ],
    [
      "a throwing toJSON",
      {
        role: "system",
        content: {
          toJSON() {
            throw new Error(HOSTILE);
          },
        },
      },
    ],
  ];
}

// Asserts the outcome first, so a test never skips its checks on a stale result.
function updatedMessage(result: StatusTransitionResult): StoredMessage {
  expect(result.outcome).toBe("updated");
  if (result.outcome !== "updated") {
    throw new Error("unreachable: asserted above");
  }
  return result.message;
}

function expectNoHostileText(error: unknown): void {
  const dump = JSON.stringify(error, Object.getOwnPropertyNames(error));
  expect(dump).not.toContain(HOSTILE);
  expect((error as Error).stack).not.toContain(HOSTILE);
  expect((error as Error).message).not.toContain(HOSTILE);
  expect((error as Error).cause).toBeUndefined();
}

/**
 * How a test builds a well-formed cursor around arbitrary content. Cursor
 * encodings are private to each implementation.
 */
export type CursorForger = (payload: unknown) => string;

/**
 * Runs the behavioral contract of the chat repositories. Every implementation
 * (SQLite, in-memory fake) must pass the same cases.
 */
export function runChatRepositoryContract(
  name: string,
  makeRepositories: (deps: ChatRepositoryDeps) => ChatRepositories,
  forgeCursor: CursorForger,
): void {
  function setup(): Fixture {
    const clock = createTestClock();
    return { repos: makeRepositories({ clock, ids: createTestIds() }), clock };
  }

  function createConversations(fixture: Fixture, count: number): Conversation[] {
    return Array.from({ length: count }, () => fixture.repos.conversations.create({}));
  }

  function appendMessages(
    fixture: Fixture,
    conversationId: string,
    count: number,
  ): StoredMessage[] {
    return Array.from({ length: count }, (_, index) =>
      fixture.repos.messages.append({
        conversationId,
        message: userMessage(`message ${String(index + 1)}`),
        status: "complete",
      }),
    );
  }

  function appendStreaming(fixture: Fixture, message: Message = userMessage("draft")) {
    const conversation = fixture.repos.conversations.create({});
    const stored = fixture.repos.messages.append({
      conversationId: conversation.id,
      message,
      status: "streaming",
    });
    return { conversation, stored };
  }

  describe(`chat repository contract: ${name}`, () => {
    describe("conversations", () => {
      it("creates with the default title", () => {
        const { repos, clock } = setup();

        const conversation = repos.conversations.create({});

        expect(conversation).toEqual({
          id: "conv_000001",
          title: "New conversation",
          createdAt: clock.now().toISOString(),
          updatedAt: clock.now().toISOString(),
          archivedAt: null,
          retrievalEnabled: null,
        });
        expect(repos.conversations.get(conversation.id)).toEqual(conversation);
      });

      it("creates with a custom title", () => {
        const { repos } = setup();

        expect(repos.conversations.create({ title: "Trip plan" }).title).toBe("Trip plan");
      });

      it("trims the title on create", () => {
        const { repos } = setup();

        expect(repos.conversations.create({ title: "  padded  " }).title).toBe("padded");
      });

      it("rejects an empty title on create", () => {
        const { repos } = setup();

        expectCode(() => repos.conversations.create({ title: "   " }), "invalid_title");
      });

      it("keeps the default title for an undefined title and rejects null", () => {
        const { repos } = setup();

        expect(repos.conversations.create({ title: undefined as never }).title).toBe(
          "New conversation",
        );
        expectCode(() => repos.conversations.create({ title: null as never }), "invalid_title");
      });

      it.each([
        ["a number", 5],
        ["null", null],
        ["an object", {}],
        ["a NUL character", "a\u0000b"],
        ["a newline", "a\nb"],
        ["a line separator", "a\u2028b"],
        ["a lone surrogate", "a\uD800b"],
      ])("rejects %s as a title on create and rename", (_label, title) => {
        const { repos } = setup();
        const conversation = repos.conversations.create({ title: "Original" });

        expectCode(() => repos.conversations.create({ title: title as never }), "invalid_title");
        expectCode(
          () => repos.conversations.rename(conversation.id, title as never),
          "invalid_title",
        );
        expect(repos.conversations.get(conversation.id)?.title).toBe("Original");
      });

      it("returns null for an unknown id", () => {
        const { repos } = setup();

        expect(repos.conversations.get("conv_999999")).toBeNull();
      });

      it("lists newest activity first", () => {
        const { repos, clock } = setup();
        const first = repos.conversations.create({});
        clock.tick();
        const second = repos.conversations.create({});
        clock.tick();
        repos.messages.append({
          conversationId: first.id,
          message: userMessage("bump"),
          status: "complete",
        });

        const ids = repos.conversations.list({}).items.map(({ id }) => id);

        expect(ids).toEqual([first.id, second.id]);
      });

      it("breaks updatedAt ties by id descending", () => {
        const { repos, clock } = setup();
        const created = createConversations({ repos, clock }, 4);

        const ids = repos.conversations.list({}).items.map(({ id }) => id);

        expect(new Set(created.map(({ updatedAt }) => updatedAt)).size).toBe(1);
        expect(ids).toEqual(created.map(({ id }) => id).reverse());
      });

      it("walks pages of one item without duplicates and ends with a null cursor", () => {
        const fixture = setup();
        const created = createConversations(fixture, 5);

        const pages = walkPages((cursor) =>
          fixture.repos.conversations.list(pageRequest(1, cursor)),
        );

        expect(pages).toHaveLength(5);
        expect(allItems(pages).map(({ id }) => id)).toEqual(created.map(({ id }) => id).reverse());
        expect(pages.at(-1)?.nextCursor).toBeNull();
        expect(pages.slice(0, -1).every((page) => page.nextCursor !== null)).toBe(true);
      });

      it("returns a null cursor when the limit equals the item count", () => {
        const fixture = setup();
        createConversations(fixture, 5);

        const page = fixture.repos.conversations.list({ limit: 5 });

        expect(page.items).toHaveLength(5);
        expect(page.nextCursor).toBeNull();
      });

      it("returns a short last page", () => {
        const fixture = setup();
        createConversations(fixture, 5);

        const pages = walkPages((cursor) =>
          fixture.repos.conversations.list(pageRequest(2, cursor)),
        );

        expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1]);
        expect(pages.at(-1)?.nextCursor).toBeNull();
      });

      it("rejects a garbage cursor", () => {
        const { repos } = setup();

        expectCode(() => repos.conversations.list({ cursor: "not-a-cursor!!" }), "invalid_cursor");
        expectCode(() => repos.conversations.list({ cursor: "garbage" }), "invalid_cursor");
      });

      it.each([
        ["a bad timestamp", { updatedAt: "yesterday", id: "conv_000001" }],
        ["a timestamp that does not round trip", { updatedAt: "2026-01-01", id: "conv_000001" }],
        ["a wrong id prefix", { updatedAt: "2026-01-01T00:00:00.000Z", id: "msg_000001" }],
        ["a missing id", { updatedAt: "2026-01-01T00:00:00.000Z" }],
        ["a non-string id", { updatedAt: "2026-01-01T00:00:00.000Z", id: 5 }],
        ["a message cursor shape", { sequence: 1 }],
        ["null", null],
        ["a string", "text"],
      ])("rejects a well-formed cursor with %s", (_label, payload) => {
        const { repos } = setup();

        expectCode(
          () => repos.conversations.list({ cursor: forgeCursor(payload) }),
          "invalid_cursor",
        );
      });

      it.each([0, 201, 1.5, -1, Number.NaN])("rejects the page limit %s", (limit) => {
        const { repos } = setup();

        expectCode(() => repos.conversations.list({ limit }), "invalid_page_limit");
      });

      // Pages are keyset based: a conversation created mid-walk sorts before the
      // cursor, so skipping or repeating an item is acceptable. Only a throw or a
      // duplicate is a bug.
      it("keeps a mid-walk cursor usable after a new conversation is created", () => {
        const fixture = setup();
        const created = createConversations(fixture, 5);
        const newestFirst = created.map(({ id }) => id).reverse();
        const firstPage = fixture.repos.conversations.list({ limit: 2 });
        fixture.clock.tick();
        fixture.repos.conversations.create({ title: "late arrival" });

        const rest = walkPages((cursor) =>
          fixture.repos.conversations.list(
            pageRequest(2, cursor ?? firstPage.nextCursor ?? undefined),
          ),
        );

        // The late arrival sorts before the cursor, so the walk misses it and
        // sees every remaining original exactly once.
        expect(firstPage.items.map(({ id }) => id)).toEqual(newestFirst.slice(0, 2));
        expect(allItems(rest).map(({ id }) => id)).toEqual(newestFirst.slice(2));
      });

      it("hides an archived conversation from the list but not from get", () => {
        const { repos } = setup();
        const kept = repos.conversations.create({});
        const archived = repos.conversations.create({});

        const result = repos.conversations.setArchived(archived.id, true);

        expect(result.archivedAt).not.toBeNull();
        expect(repos.conversations.list({}).items.map(({ id }) => id)).toEqual([kept.id]);
        expect(repos.conversations.get(archived.id)).toEqual(result);
      });

      it("restores a conversation on unarchive", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});
        repos.conversations.setArchived(conversation.id, true);

        const restored = repos.conversations.setArchived(conversation.id, false);

        expect(restored.archivedAt).toBeNull();
        expect(repos.conversations.list({}).items.map(({ id }) => id)).toEqual([conversation.id]);
      });

      it("keeps the original archivedAt when archiving twice", () => {
        const { repos, clock } = setup();
        const conversation = repos.conversations.create({});
        clock.tick();
        const archivedTime = clock.now().toISOString();
        const first = repos.conversations.setArchived(conversation.id, true);
        clock.tick();

        const second = repos.conversations.setArchived(conversation.id, true);

        expect(first.archivedAt).toBe(archivedTime);
        expect(second.archivedAt).toBe(archivedTime);
      });

      it("treats unarchiving an active conversation as a no-op", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        expect(repos.conversations.setArchived(conversation.id, false)).toEqual(conversation);
      });

      it("rejects archiving an unknown conversation", () => {
        const { repos } = setup();

        expectCode(
          () => repos.conversations.setArchived("conv_999999", true),
          "conversation_not_found",
        );
        expectCode(
          () => repos.conversations.setArchived("conv_999999", false),
          "conversation_not_found",
        );
      });

      it("renames and trims", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        const renamed = repos.conversations.rename(conversation.id, "  Renamed  ");

        expect(renamed.title).toBe("Renamed");
        expect(repos.conversations.get(conversation.id)?.title).toBe("Renamed");
      });

      it.each([
        ["empty", ""],
        ["whitespace", "   \n\t "],
        ["too long", "a".repeat(MAX_TITLE + 1)],
      ])("rejects a %s title on rename", (_label, title) => {
        const { repos } = setup();
        const conversation = repos.conversations.create({ title: "Original" });

        expectCode(() => repos.conversations.rename(conversation.id, title), "invalid_title");
        expect(repos.conversations.get(conversation.id)?.title).toBe("Original");
      });

      it("accepts a title of exactly the maximum length", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        const renamed = repos.conversations.rename(conversation.id, "a".repeat(MAX_TITLE));

        expect(renamed.title).toHaveLength(MAX_TITLE);
      });

      it("rejects renaming an unknown conversation", () => {
        const { repos } = setup();

        expectCode(() => repos.conversations.rename("conv_999999", "x"), "conversation_not_found");
      });

      it("reports an invalid title before a missing conversation on rename", () => {
        const { repos } = setup();

        expectCode(() => repos.conversations.rename("conv_999999", " "), "invalid_title");
      });

      it("does not change updatedAt on rename or archive", () => {
        const { repos, clock } = setup();
        const conversation = repos.conversations.create({});
        clock.tick();

        const renamed = repos.conversations.rename(conversation.id, "Renamed");
        const archived = repos.conversations.setArchived(conversation.id, true);

        expect(renamed.updatedAt).toBe(conversation.updatedAt);
        expect(archived.updatedAt).toBe(conversation.updatedAt);
      });

      describe("update", () => {
        it("applies the title and the archive state together", () => {
          const { repos } = setup();
          const conversation = repos.conversations.create({ title: "Old" });

          const updated = repos.conversations.update(conversation.id, {
            title: "  New  ",
            archived: true,
          });

          expect(updated.title).toBe("New");
          expect(updated.archivedAt).not.toBeNull();
          expect(repos.conversations.get(conversation.id)).toEqual(updated);
        });

        it("sets, reads back and resets the retrieval switch with the other fields", () => {
          const { repos } = setup();
          const conversation = repos.conversations.create({ title: "Old" });
          expect(conversation.retrievalEnabled).toBeNull();

          expect(
            repos.conversations.update(conversation.id, { retrievalEnabled: false })
              .retrievalEnabled,
          ).toBe(false);
          expect(repos.conversations.get(conversation.id)?.retrievalEnabled).toBe(false);
          const both = repos.conversations.update(conversation.id, {
            title: "New",
            retrievalEnabled: true,
          });
          expect(both).toMatchObject({ title: "New", retrievalEnabled: true });
          expect(
            repos.conversations.update(conversation.id, { retrievalEnabled: null })
              .retrievalEnabled,
          ).toBeNull();
          // A patch without the key leaves it alone.
          repos.conversations.update(conversation.id, { retrievalEnabled: true });
          expect(
            repos.conversations.update(conversation.id, { title: "Again" }).retrievalEnabled,
          ).toBe(true);
        });

        it("does not change the switch when the title is invalid, and fails for a missing conversation", () => {
          const { repos } = setup();
          const conversation = repos.conversations.create({ title: "Old" });

          expectCode(
            () =>
              repos.conversations.update(conversation.id, { title: "  ", retrievalEnabled: true }),
            "invalid_title",
          );
          expect(repos.conversations.get(conversation.id)?.retrievalEnabled).toBeNull();
          expectCode(
            () => repos.conversations.update("conv_999999", { retrievalEnabled: true }),
            "conversation_not_found",
          );
        });

        it("applies neither change when the title is invalid", () => {
          const { repos } = setup();
          const conversation = repos.conversations.create({ title: "Old" });

          expectCode(
            () => repos.conversations.update(conversation.id, { title: "   ", archived: true }),
            "invalid_title",
          );

          expect(repos.conversations.get(conversation.id)).toEqual(conversation);
        });

        it("reports an invalid title before a missing conversation", () => {
          const { repos } = setup();

          expectCode(
            () => repos.conversations.update("conv_999999", { title: " " }),
            "invalid_title",
          );
        });

        it("rejects an unknown conversation", () => {
          const { repos } = setup();

          expectCode(
            () => repos.conversations.update("conv_999999", { archived: true }),
            "conversation_not_found",
          );
          expectCode(() => repos.conversations.update("conv_999999", {}), "conversation_not_found");
        });

        it("keeps the first archivedAt when archiving twice", () => {
          const { repos, clock } = setup();
          const conversation = repos.conversations.create({});
          const first = repos.conversations.update(conversation.id, { archived: true });
          clock.tick();

          const second = repos.conversations.update(conversation.id, { archived: true });

          expect(second.archivedAt).toBe(first.archivedAt);
        });

        it("unarchives", () => {
          const { repos } = setup();
          const conversation = repos.conversations.create({});
          repos.conversations.update(conversation.id, { archived: true });

          const restored = repos.conversations.update(conversation.id, { archived: false });

          expect(restored.archivedAt).toBeNull();
        });

        it("changes only the given field", () => {
          const { repos } = setup();
          const conversation = repos.conversations.create({ title: "Keep" });

          const archived = repos.conversations.update(conversation.id, { archived: true });
          const renamed = repos.conversations.update(conversation.id, { title: "Other" });

          expect(archived.title).toBe("Keep");
          expect(renamed.archivedAt).toBe(archived.archivedAt);
        });

        it("returns the conversation unchanged for an empty patch", () => {
          const { repos } = setup();
          const conversation = repos.conversations.create({});

          expect(repos.conversations.update(conversation.id, {})).toEqual(conversation);
        });

        it("does not change updatedAt", () => {
          const { repos, clock } = setup();
          const conversation = repos.conversations.create({});
          clock.tick();

          const updated = repos.conversations.update(conversation.id, {
            title: "Renamed",
            archived: true,
          });

          expect(updated.updatedAt).toBe(conversation.updatedAt);
        });
      });

      it("changes updatedAt on append", () => {
        const { repos, clock } = setup();
        const conversation = repos.conversations.create({});
        clock.tick();

        repos.messages.append({
          conversationId: conversation.id,
          message: userMessage("hi"),
          status: "complete",
        });

        const updated = repos.conversations.get(conversation.id);
        expect(updated?.updatedAt).toBe(clock.now().toISOString());
        expect(updated?.updatedAt).not.toBe(conversation.updatedAt);
        expect(updated?.createdAt).toBe(conversation.createdAt);
      });

      it("never lowers updatedAt when the clock moves backwards", () => {
        const { repos, clock } = setup();
        const conversation = repos.conversations.create({});
        clock.set("2026-06-01T00:00:00.000Z");
        repos.messages.append(appendInput(conversation.id, userMessage("later")));
        clock.set("2026-01-02T00:00:00.000Z");

        repos.messages.append(appendInput(conversation.id, userMessage("earlier")));

        expect(repos.conversations.get(conversation.id)?.updatedAt).toBe(
          "2026-06-01T00:00:00.000Z",
        );
      });

      it("returns copies that do not alias stored state", () => {
        const { repos } = setup();
        const created = repos.conversations.create({ title: "Stable" });

        (created as { title: string }).title = "Mutated";
        const [listed] = repos.conversations.list({}).items;
        if (listed !== undefined) {
          (listed as { title: string }).title = "Mutated too";
        }

        expect(repos.conversations.get(created.id)?.title).toBe("Stable");
        expect(repos.conversations.list({}).items[0]?.title).toBe("Stable");
      });
    });

    describe("messages: append and list", () => {
      it("assigns contiguous sequences from 1, independently per conversation", () => {
        const { repos, clock } = setup();
        const [first, second] = createConversations({ repos, clock }, 2);
        const firstId = first?.id ?? "";
        const secondId = second?.id ?? "";

        const sequences = [firstId, secondId, firstId, firstId, secondId].map(
          (conversationId) =>
            repos.messages.append({
              conversationId,
              message: userMessage("x"),
              status: "complete",
            }).sequence,
        );

        expect(sequences).toEqual([1, 1, 2, 3, 2]);
      });

      it("rejects an append to an unknown conversation", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.messages.append({
              conversationId: "conv_999999",
              message: userMessage("x"),
              status: "complete",
            }),
          "conversation_not_found",
        );
      });

      it("rejects an oversized message and leaves no gap in the sequence", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});

        expectCode(
          () =>
            fixture.repos.messages.append({
              conversationId: conversation.id,
              message: oversizedSystemMessage(),
              status: "complete",
            }),
          "message_too_large",
        );

        const [stored] = appendMessages(fixture, conversation.id, 1);
        expect(stored?.sequence).toBe(1);
      });

      it("reports a missing conversation before an oversized message", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.messages.append({
              conversationId: "conv_999999",
              message: oversizedSystemMessage(),
              status: "complete",
            }),
          "conversation_not_found",
        );
      });

      it("accepts a message just under the size limit", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});
        const overhead = JSON.stringify(systemMessage("")).length;

        const stored = repos.messages.append({
          conversationId: conversation.id,
          message: systemMessage("x".repeat(MAX_MESSAGE_JSON_LENGTH - overhead)),
          status: "complete",
        });

        expect(stored.sequence).toBe(1);
      });

      it.each([
        ["status", "done"],
        ["empty status", ""],
        ["a hostile status", HOSTILE],
      ])("rejects an append with %s as invalid_status", (_label, status) => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        const error = errorOf(() =>
          repos.messages.append(appendInput(conversation.id, userMessage("x"), castStatus(status))),
        );

        expect(error).toMatchObject({ code: "invalid_status" });
        expectNoHostileText(error);
        expect(repos.messages.list(conversation.id, {}).items).toEqual([]);
      });

      it("reports an invalid status before a missing conversation", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.messages.append(
              appendInput("conv_999999", oversizedSystemMessage(), castStatus("done")),
            ),
          "invalid_status",
        );
      });

      it.each(hostileMessages())(
        "turns %s into invalid_message without leaking and keeps the sequence",
        (_label, message) => {
          const fixture = setup();
          const conversation = fixture.repos.conversations.create({});

          const error = errorOf(() =>
            fixture.repos.messages.append(appendInput(conversation.id, message as Message)),
          );

          expect(error).toBeInstanceOf(RepositoryError);
          expect(error).toMatchObject({ code: "invalid_message" });
          expectNoHostileText(error);
          expect(appendMessages(fixture, conversation.id, 1)[0]?.sequence).toBe(1);
        },
      );

      it("accepts nesting of exactly MAX_JSON_DEPTH and rejects one level more", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        const atLimit = assistantWithTotalDepth(MAX_JSON_DEPTH);

        const stored = fixture.repos.messages.append(appendInput(conversation.id, atLimit));

        expect(stored.message).toEqual(atLimit);
        expectCode(
          () =>
            fixture.repos.messages.append(
              appendInput(conversation.id, assistantWithTotalDepth(MAX_JSON_DEPTH + 1)),
            ),
          "message_too_large",
        );
        expect(fixture.repos.messages.list(conversation.id, {}).items).toEqual([stored]);
      });

      it("bounds provider metadata by depth and size", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        const attempt = (providerMetadata: JsonObject) =>
          fixture.repos.messages.append({
            ...appendInput(conversation.id, userMessage("x")),
            providerMetadata,
          });
        const overhead = JSON.stringify({ k: "" }).length;

        const deepest = attempt(nestedJson(MAX_JSON_DEPTH));
        const largest = attempt({ k: "a".repeat(MAX_METADATA_JSON_LENGTH - overhead) });

        expect(deepest.providerMetadata).toEqual(nestedJson(MAX_JSON_DEPTH));
        expect(largest.providerMetadata).not.toBeNull();
        expectCode(() => attempt(nestedJson(MAX_JSON_DEPTH + 1)), "message_too_large");
        expectCode(
          () => attempt({ k: "a".repeat(MAX_METADATA_JSON_LENGTH - overhead + 1) }),
          "message_too_large",
        );
        expect(fixture.repos.messages.list(conversation.id, {}).items).toHaveLength(2);
      });

      it("lists in ascending sequence order", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        appendMessages(fixture, conversation.id, 4);

        const sequences = fixture.repos.messages
          .list(conversation.id, {})
          .items.map(({ sequence }) => sequence);

        expect(sequences).toEqual([1, 2, 3, 4]);
      });

      it("orders by sequence even when the clock moves backwards", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        fixture.clock.set("2026-06-01T00:00:00.000Z");
        const [first] = appendMessages(fixture, conversation.id, 1);
        fixture.clock.set("2026-01-01T00:00:00.000Z");
        const [second] = appendMessages(fixture, conversation.id, 1);

        const ids = fixture.repos.messages.list(conversation.id, {}).items.map(({ id }) => id);

        expect(ids).toEqual([first?.id, second?.id]);
        expect(second?.sequence).toBe(2);
      });

      it("walks pages of one message without duplicates and ends with a null cursor", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        const stored = appendMessages(fixture, conversation.id, 5);

        const pages = walkPages((cursor) =>
          fixture.repos.messages.list(conversation.id, pageRequest(1, cursor)),
        );

        expect(pages).toHaveLength(5);
        expect(allItems(pages)).toEqual(stored);
        expect(pages.at(-1)?.nextCursor).toBeNull();
      });

      it("returns a null cursor when the limit equals the message count", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        appendMessages(fixture, conversation.id, 3);

        const page = fixture.repos.messages.list(conversation.id, { limit: 3 });

        expect(page.items).toHaveLength(3);
        expect(page.nextCursor).toBeNull();
      });

      it("returns a short last page", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        appendMessages(fixture, conversation.id, 5);

        const pages = walkPages((cursor) =>
          fixture.repos.messages.list(conversation.id, pageRequest(2, cursor)),
        );

        expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1]);
      });

      it("returns an empty page for a conversation without messages", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        expect(repos.messages.list(conversation.id, {})).toEqual({ items: [], nextCursor: null });
      });

      it("rejects a garbage cursor", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        expectCode(
          () => repos.messages.list(conversation.id, { cursor: "not-a-cursor!!" }),
          "invalid_cursor",
        );
        expectCode(
          () => repos.messages.list(conversation.id, { cursor: "garbage" }),
          "invalid_cursor",
        );
      });

      it.each([
        ["zero", { sequence: 0 }],
        ["negative", { sequence: -1 }],
        ["fractional", { sequence: 1.5 }],
        ["a string", { sequence: "1" }],
        ["unsafe", { sequence: Number.MAX_SAFE_INTEGER + 2 }],
        ["a conversation cursor shape", { updatedAt: "2026-01-01T00:00:00.000Z", id: "conv_1" }],
        ["null", null],
      ])("rejects a well-formed message cursor with %s", (_label, payload) => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        expectCode(
          () => repos.messages.list(conversation.id, { cursor: forgeCursor(payload) }),
          "invalid_cursor",
        );
      });

      it.each([0, 201, 1.5])("rejects the page limit %s", (limit) => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        expectCode(() => repos.messages.list(conversation.id, { limit }), "invalid_page_limit");
      });

      it("rejects listing an unknown conversation", () => {
        const { repos } = setup();

        expectCode(() => repos.messages.list("conv_999999", {}), "conversation_not_found");
      });

      it("keeps message pages of different conversations apart", () => {
        const fixture = setup();
        const [first, second] = createConversations(fixture, 2);
        appendMessages(fixture, first?.id ?? "", 2);
        appendMessages(fixture, second?.id ?? "", 3);

        expect(fixture.repos.messages.list(first?.id ?? "", {}).items).toHaveLength(2);
        expect(fixture.repos.messages.list(second?.id ?? "", {}).items).toHaveLength(3);
      });

      it("returns the last N messages in ascending order", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        appendMessages(fixture, conversation.id, 5);

        const recent = fixture.repos.messages.listRecent(conversation.id, 2);

        expect(recent.map(({ sequence }) => sequence)).toEqual([4, 5]);
      });

      it("returns everything when fewer than N messages exist", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        appendMessages(fixture, conversation.id, 2);

        const recent = fixture.repos.messages.listRecent(conversation.id, 10);

        expect(recent.map(({ sequence }) => sequence)).toEqual([1, 2]);
      });

      it("validates the listRecent limit and conversation", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});

        for (const limit of [0, 201, 1.5]) {
          expectCode(() => repos.messages.listRecent(conversation.id, limit), "invalid_page_limit");
        }
        expectCode(() => repos.messages.listRecent("conv_999999", 5), "conversation_not_found");
      });

      it("round trips every role with deep equality", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});
        const messages: Message[] = [
          systemMessage("You are Anton."),
          {
            role: "user",
            content: [
              { type: "text", text: "What is in this picture?" },
              { type: "image", reference: "img_abc", mediaType: "image/png" },
            ],
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "Let me search." }],
            toolCalls: [
              {
                id: "call_1",
                name: "obsidian.search",
                arguments: { query: "notes", limit: 3, nested: { flags: [true, null, 1.5] } },
              },
            ],
          },
          toolResultMessage("call_1", "boom", true),
        ];

        const appended = messages.map((message) =>
          repos.messages.append({ conversationId: conversation.id, message, status: "complete" }),
        );

        const listed = repos.messages.list(conversation.id, {}).items;
        expect(listed.map(({ message }) => message)).toEqual(messages);
        expect(listed).toEqual(appended);
      });

      it("round trips provider metadata, null and non-null", () => {
        const { repos } = setup();
        const conversation = repos.conversations.create({});
        const metadata: JsonObject = { requestId: "abc", usage: { inputTokens: 3 }, tags: ["a"] };

        const without = repos.messages.append({
          conversationId: conversation.id,
          message: userMessage("a"),
          status: "complete",
        });
        const withMetadata = repos.messages.append({
          conversationId: conversation.id,
          message: userMessage("b"),
          status: "complete",
          providerMetadata: metadata,
        });

        expect(without.providerMetadata).toBeNull();
        expect(withMetadata.providerMetadata).toEqual(metadata);
        const listed = repos.messages.list(conversation.id, {}).items;
        expect(listed.map(({ providerMetadata }) => providerMetadata)).toEqual([null, metadata]);
      });

      it("stores the status and the clock time", () => {
        const { repos, clock } = setup();
        const conversation = repos.conversations.create({});
        clock.tick();

        const stored = repos.messages.append({
          conversationId: conversation.id,
          message: userMessage("x"),
          status: "streaming",
        });

        expect(stored.status).toBe("streaming");
        expect(stored.conversationId).toBe(conversation.id);
        expect(stored.createdAt).toBe(clock.now().toISOString());
      });

      it("appends to an archived conversation", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        fixture.repos.conversations.setArchived(conversation.id, true);

        const [stored] = appendMessages(fixture, conversation.id, 1);

        expect(stored?.sequence).toBe(1);
      });
    });

    describe("messages: transitionStatus", () => {
      it("finalizes streaming to complete, replacing content and metadata", () => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture, {
          role: "assistant",
          content: [],
          toolCalls: [],
        });
        const finalMessage: Message = {
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          toolCalls: [],
        };

        const result = fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
          expected: "streaming",
          next: "complete",
          message: finalMessage,
          providerMetadata: { finishReason: "stop" },
        });

        expect(result).toEqual({
          outcome: "updated",
          message: {
            ...stored,
            status: "complete",
            message: finalMessage,
            providerMetadata: { finishReason: "stop" },
          },
        });
        const reread = fixture.repos.messages.list(stored.conversationId, {}).items[0];
        expect(reread).toEqual(updatedMessage(result));
      });

      it.each(["failed", "cancelled"] as const)("moves streaming to %s", (next) => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture);

        const result = fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
          expected: "streaming",
          next,
        });

        const updated = updatedMessage(result);
        expect(updated.status).toBe(next);
        expect(updated.message).toEqual(stored.message);
      });

      it("returns stale with the actual status when finalized twice", () => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture);
        fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
          expected: "streaming",
          next: "complete",
        });

        const second = fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
          expected: "streaming",
          next: "failed",
        });

        expect(second).toEqual({ outcome: "stale", actualStatus: "complete" });
        expect(fixture.repos.messages.list(stored.conversationId, {}).items[0]?.status).toBe(
          "complete",
        );
      });

      it.each(["complete", "failed", "cancelled"] as const)(
        "refuses any transition out of %s",
        (terminal) => {
          const fixture = setup();
          const { stored } = appendStreaming(fixture);
          fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
            expected: "streaming",
            next: terminal,
          });

          for (const next of ["streaming", "complete", "failed", "cancelled"] as const) {
            expectCode(
              () =>
                fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
                  expected: terminal,
                  next,
                }),
              "invalid_status_transition",
            );
          }
        },
      );

      it("refuses a transition to the same status", () => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture);

        expectCode(
          () =>
            fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
              expected: "streaming",
              next: "streaming",
            }),
          "invalid_status_transition",
        );
      });

      it("rejects a role change and keeps the stored message", () => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture);

        expectCode(
          () =>
            fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
              expected: "streaming",
              next: "complete",
              message: systemMessage("different role"),
            }),
          "role_changed",
        );
        expect(fixture.repos.messages.list(stored.conversationId, {}).items[0]).toEqual(stored);
      });

      it("rejects an oversized replacement and keeps the stored message", () => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture, systemMessage("draft"));

        expectCode(
          () =>
            fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
              expected: "streaming",
              next: "complete",
              message: oversizedSystemMessage(),
            }),
          "message_too_large",
        );
        expect(fixture.repos.messages.list(stored.conversationId, {}).items[0]).toEqual(stored);
      });

      it("rejects an unknown message id", () => {
        const { repos } = setup();

        expectCode(
          () =>
            repos.messages.transitionStatus("conv_999999", "msg_999999", {
              expected: "streaming",
              next: "complete",
            }),
          "message_not_found",
        );
      });

      it("keeps provider metadata when undefined and clears it when null", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        const append = () =>
          fixture.repos.messages.append({
            conversationId: conversation.id,
            message: userMessage("x"),
            status: "streaming",
            providerMetadata: { keep: true },
          });
        const keptSource = append();
        const clearedSource = append();

        const kept = fixture.repos.messages.transitionStatus(
          keptSource.conversationId,
          keptSource.id,
          {
            expected: "streaming",
            next: "complete",
          },
        );
        const cleared = fixture.repos.messages.transitionStatus(
          clearedSource.conversationId,
          clearedSource.id,
          {
            expected: "streaming",
            next: "complete",
            providerMetadata: null,
          },
        );

        expect(updatedMessage(kept).providerMetadata).toEqual({ keep: true });
        expect(updatedMessage(cleared).providerMetadata).toBeNull();
      });

      it.each([
        ["expected", { expected: castStatus("done"), next: "complete" as const }],
        ["next", { expected: "streaming" as const, next: castStatus(HOSTILE) }],
      ])("rejects an unknown %s status as invalid_status", (_label, change) => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture);

        const error = errorOf(() =>
          fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, change),
        );

        expect(error).toMatchObject({ code: "invalid_status" });
        expectNoHostileText(error);
        expect(fixture.repos.messages.list(stored.conversationId, {}).items[0]).toEqual(stored);
      });

      it.each(hostileMessages())(
        "turns a replacement with %s into invalid_message and keeps the stored message",
        (_label, message) => {
          const fixture = setup();
          // The role must match the stored one, or role_changed would come first.
          const draft =
            (message as Message).role === "assistant" ? emptyAssistant() : systemMessage("draft");
          const { stored } = appendStreaming(fixture, draft);

          const error = errorOf(() =>
            fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
              expected: "streaming",
              next: "complete",
              message: message as Message,
            }),
          );

          expect(error).toMatchObject({ code: "invalid_message" });
          expectNoHostileText(error);
          expect(fixture.repos.messages.list(stored.conversationId, {}).items[0]).toEqual(stored);
        },
      );

      it("bounds a replacement message and replacement metadata by depth", () => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture, {
          role: "assistant",
          content: [],
          toolCalls: [],
        });
        const change = { expected: "streaming", next: "complete" } as const;
        const transition = (extra: object) =>
          fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
            ...change,
            ...extra,
          });

        expectCode(
          () => transition({ message: assistantWithTotalDepth(MAX_JSON_DEPTH + 1) }),
          "message_too_large",
        );
        expectCode(
          () => transition({ providerMetadata: nestedJson(MAX_JSON_DEPTH + 1) }),
          "message_too_large",
        );
        expect(fixture.repos.messages.list(stored.conversationId, {}).items[0]).toEqual(stored);
        const done = transition({
          message: assistantWithTotalDepth(MAX_JSON_DEPTH),
          providerMetadata: nestedJson(MAX_JSON_DEPTH),
        });
        expect(updatedMessage(done).providerMetadata).toEqual(nestedJson(MAX_JSON_DEPTH));
      });

      describe("scope", () => {
        it("treats a message of another conversation as not found and leaves it unchanged", () => {
          const fixture = setup();
          const { stored } = appendStreaming(fixture);
          const other = fixture.repos.conversations.create({});

          expectCode(
            () =>
              fixture.repos.messages.transitionStatus(other.id, stored.id, {
                expected: "streaming",
                next: "complete",
                message: userMessage("hijacked"),
              }),
            "message_not_found",
          );
          expect(fixture.repos.messages.list(stored.conversationId, {}).items[0]).toEqual(stored);
        });

        it("gives an unknown conversation the same error as an unknown message", () => {
          const fixture = setup();
          const { stored } = appendStreaming(fixture);

          const wrongConversation = errorOf(() =>
            fixture.repos.messages.transitionStatus("conv_999999", stored.id, {
              expected: "streaming",
              next: "complete",
            }),
          );
          const wrongMessage = errorOf(() =>
            fixture.repos.messages.transitionStatus(stored.conversationId, "msg_999999", {
              expected: "streaming",
              next: "complete",
            }),
          );

          // The text echoes the id the caller passed, and nothing else differs.
          const withoutId = (error: unknown, id: string) =>
            (error as Error).message.replace(id, "<id>");
          expect(wrongConversation).toMatchObject({ code: "message_not_found" });
          expect(withoutId(wrongConversation, stored.id)).toBe(
            withoutId(wrongMessage, "msg_999999"),
          );
        });
      });

      // The order is part of the contract: invalid_status, message_not_found,
      // invalid_status_transition, stale, role_changed, then invalid_message or
      // message_too_large for the replacement message and metadata.
      describe("check order", () => {
        it("reports an unknown status before an unknown message", () => {
          const { repos } = setup();

          expectCode(
            () =>
              repos.messages.transitionStatus("conv_999999", "msg_999999", {
                expected: castStatus("done"),
                next: "complete",
              }),
            "invalid_status",
          );
        });

        it("reports an unknown message before an invalid transition", () => {
          const { repos } = setup();

          expectCode(
            () =>
              repos.messages.transitionStatus("conv_999999", "msg_999999", {
                expected: "complete",
                next: "streaming",
              }),
            "message_not_found",
          );
        });

        it("reports an invalid transition before a stale status", () => {
          const fixture = setup();
          const { stored } = appendStreaming(fixture);

          // The stored status is streaming, so `expected: complete` is also stale.
          expectCode(
            () =>
              fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
                expected: "complete",
                next: "failed",
              }),
            "invalid_status_transition",
          );
        });

        it("reports stale before a role change or an invalid replacement", () => {
          const fixture = setup();
          const conversation = fixture.repos.conversations.create({});
          const stored = fixture.repos.messages.append({
            conversationId: conversation.id,
            message: userMessage("done"),
            status: "complete",
          });

          const result = fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
            expected: "streaming",
            next: "failed",
            message: oversizedSystemMessage(),
          });

          expect(result).toEqual({ outcome: "stale", actualStatus: "complete" });
        });

        it("reports a role change before an oversized message", () => {
          const fixture = setup();
          const { stored } = appendStreaming(fixture);

          expectCode(
            () =>
              fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
                expected: "streaming",
                next: "complete",
                message: oversizedSystemMessage(),
              }),
            "role_changed",
          );
        });
      });

      it("does not bump the conversation updatedAt", () => {
        const fixture = setup();
        const { conversation, stored } = appendStreaming(fixture);
        const before = fixture.repos.conversations.get(conversation.id);
        fixture.clock.tick();

        fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
          expected: "streaming",
          next: "complete",
        });

        expect(fixture.repos.conversations.get(conversation.id)?.updatedAt).toBe(before?.updatedAt);
      });

      it("returns copies that do not alias stored state", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        const appended = fixture.repos.messages.append({
          conversationId: conversation.id,
          message: systemMessage("original"),
          status: "streaming",
          providerMetadata: { note: "original" },
        });

        (appended as { status: string }).status = "failed";
        (appended.message as { content: string }).content = "mutated";
        (appended.providerMetadata as { note: string }).note = "mutated";
        const listed = fixture.repos.messages.list(conversation.id, {}).items[0];
        (listed?.message as { content: string }).content = "mutated too";

        const reread = fixture.repos.messages.list(conversation.id, {}).items[0];
        expect(reread?.status).toBe("streaming");
        expect(reread?.message).toEqual(systemMessage("original"));
        expect(reread?.providerMetadata).toEqual({ note: "original" });

        const finalized = fixture.repos.messages.transitionStatus(
          appended.conversationId,
          appended.id,
          {
            expected: "streaming",
            next: "complete",
          },
        );
        (updatedMessage(finalized).message as { content: string }).content = "mutated three";
        expect(fixture.repos.messages.list(conversation.id, {}).items[0]?.message).toEqual(
          systemMessage("original"),
        );
      });
    });

    describe("messages: failInterruptedStreaming", () => {
      function statusesOf(fixture: Fixture, conversationId: string): MessageStatus[] {
        return fixture.repos.messages.list(conversationId, {}).items.map(({ status }) => status);
      }

      it("returns 0 on an empty store", () => {
        const { repos } = setup();

        expect(repos.messages.failInterruptedStreaming()).toBe(0);
      });

      it("fails streaming messages across conversations and returns the count", () => {
        const fixture = setup();
        const [first, second] = createConversations(fixture, 2);
        const append = (conversationId: string) =>
          fixture.repos.messages.append(appendInput(conversationId, userMessage("x"), "streaming"));
        append(first?.id ?? "");
        append(first?.id ?? "");
        append(second?.id ?? "");

        const recovered = fixture.repos.messages.failInterruptedStreaming();

        expect(recovered).toBe(3);
        expect(statusesOf(fixture, first?.id ?? "")).toEqual(["failed", "failed"]);
        expect(statusesOf(fixture, second?.id ?? "")).toEqual(["failed"]);
      });

      it("leaves complete, failed and cancelled messages untouched", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        for (const status of ["complete", "failed", "cancelled"] as const) {
          fixture.repos.messages.append(appendInput(conversation.id, userMessage(status), status));
        }
        const before = fixture.repos.messages.list(conversation.id, {}).items;

        const recovered = fixture.repos.messages.failInterruptedStreaming();

        expect(recovered).toBe(0);
        expect(fixture.repos.messages.list(conversation.id, {}).items).toEqual(before);
      });

      it("returns 0 on a second call", () => {
        const fixture = setup();
        appendStreaming(fixture);
        fixture.repos.messages.failInterruptedStreaming();

        expect(fixture.repos.messages.failInterruptedStreaming()).toBe(0);
      });

      it("changes only the status, not content, sequence, createdAt, metadata or updatedAt", () => {
        const fixture = setup();
        const conversation = fixture.repos.conversations.create({});
        const stored = fixture.repos.messages.append({
          ...appendInput(conversation.id, userMessage("partial"), "streaming"),
          providerMetadata: { requestId: "abc" },
        });
        const conversationBefore = fixture.repos.conversations.get(conversation.id);
        fixture.clock.tick();

        fixture.repos.messages.failInterruptedStreaming();

        expect(fixture.repos.messages.list(conversation.id, {}).items).toEqual([
          { ...stored, status: "failed" },
        ]);
        expect(fixture.repos.conversations.get(conversation.id)).toEqual(conversationBefore);
      });

      it("makes a later streaming transition stale with the failed status", () => {
        const fixture = setup();
        const { stored } = appendStreaming(fixture);
        fixture.repos.messages.failInterruptedStreaming();

        const result = fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
          expected: "streaming",
          next: "complete",
        });

        expect(result).toEqual({ outcome: "stale", actualStatus: "failed" });
      });
    });
  });
}
