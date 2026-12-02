import { join } from "node:path";
import {
  CorruptRowError,
  MAX_JSON_DEPTH,
  MAX_MESSAGE_JSON_LENGTH,
  MAX_METADATA_JSON_LENGTH,
  RepositoryError,
  systemMessage,
  userMessage,
  type ChatRepositories,
  type Message,
  type MessageStatus,
  type IdGenerator,
  type IdPrefix,
} from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase } from "../migrations/migrate-database.js";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { makeTempDir, removeTempDirs } from "../test-helpers.js";
import { createTestClock, createTestIds } from "../testing/chat-repository-contract.js";
import { createSqliteChatRepositories } from "./create-sqlite-chat-repositories.js";

const SECRET = "SECRET-marker-must-not-leak";
const APPENDS_PER_CONNECTION = 50;
const SHORT_BUSY_TIMEOUT_MS = 50;
const OVERSIZED_CURSOR_LENGTH = 10_000;

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
  removeTempDirs();
});

function openFileDatabase(path: string, busyTimeoutMs?: number): SqliteDatabase {
  const db = openDatabase(busyTimeoutMs === undefined ? { path } : { path, busyTimeoutMs });
  openDatabases.push(db);
  return db;
}

interface Fixture {
  readonly db: SqliteDatabase;
  readonly repos: ChatRepositories;
  readonly path: string;
}

function setup(): Fixture {
  const path = join(makeTempDir(), "chat.db");
  const db = openFileDatabase(path);
  migrateDatabase(db);
  const repos = createSqliteChatRepositories(db, {
    clock: createTestClock(),
    ids: createTestIds(),
  });
  return { db, repos, path };
}

// Distinct tags keep ids unique across two connections to one file.
function createTaggedIds(tag: string): IdGenerator {
  let counter = 0;
  return {
    next(prefix: IdPrefix) {
      counter += 1;
      return `${prefix}_${tag}${String(counter).padStart(6, "0")}`;
    },
  };
}

function errorOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectNoLeak(error: unknown): void {
  const text = JSON.stringify(error, Object.getOwnPropertyNames(error));
  expect(text).not.toContain(SECRET);
  expect((error as Error).stack).not.toContain(SECRET);
  expect((error as Error).message).not.toContain(SECRET);
  expect((error as Error).cause).toBeUndefined();
}

function expectCorrupt(error: unknown, rowId: string, column: string): void {
  expect(error).toBeInstanceOf(CorruptRowError);
  expect(error).toMatchObject({ code: "corrupt_row", rowId, column });
  expectNoLeak(error);
}

function countRows(db: SqliteDatabase, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.["total"]);
}

function readSequences(db: SqliteDatabase, conversationId: string): number[] {
  return db
    .prepare("SELECT sequence FROM messages WHERE conversation_id = ? ORDER BY sequence")
    .all(conversationId)
    .map((row) => Number(row["sequence"]));
}

function seedMessage(fixture: Fixture, status: "streaming" | "complete" = "complete") {
  const conversation = fixture.repos.conversations.create({ title: SECRET });
  const stored = fixture.repos.messages.append({
    conversationId: conversation.id,
    message: userMessage(SECRET),
    status,
  });
  return { conversation, stored };
}

// The CHECK constraints stop most bad values, so the corruption tests switch
// them off for the raw write only, which is how a damaged file would look.
function corruptRow(db: SqliteDatabase, sql: string, ...parameters: string[]): void {
  db.exec("PRAGMA ignore_check_constraints = ON");
  db.prepare(sql).run(...parameters);
  db.exec("PRAGMA ignore_check_constraints = OFF");
}

describe("corrupt message rows", () => {
  const cases: readonly [string, string, string][] = [
    [
      "an invalid content shape",
      `UPDATE messages SET content_json = '{"role":"user","content":"${SECRET}"}' WHERE id = ?`,
      "content_json",
    ],
    [
      "unparsable content",
      `UPDATE messages SET content_json = '{${SECRET}' WHERE id = ?`,
      "content_json",
    ],
    [
      "a role that disagrees with the content",
      "UPDATE messages SET role = 'system' WHERE id = ?",
      "role",
    ],
    [
      "invalid provider metadata",
      `UPDATE messages SET provider_metadata_json = '["${SECRET}"]' WHERE id = ?`,
      "provider_metadata_json",
    ],
    ["a bad timestamp", `UPDATE messages SET created_at = '${SECRET}' WHERE id = ?`, "created_at"],
    ["a bad status", `UPDATE messages SET status = '${SECRET}' WHERE id = ?`, "status"],
    [
      "content with the secret as a key name",
      `UPDATE messages SET content_json = '{"role":"system","content":"x","${SECRET}":1}' WHERE id = ?`,
      "content_json",
    ],
    [
      "content with the secret as the role",
      `UPDATE messages SET content_json = '{"role":"${SECRET}","content":"x"}' WHERE id = ?`,
      "content_json",
    ],
    [
      "metadata that is a bare secret string",
      `UPDATE messages SET provider_metadata_json = '"${SECRET}"' WHERE id = ?`,
      "provider_metadata_json",
    ],
  ];

  it.each(cases)("reports %s without leaking the content", (_label, sql, column) => {
    const fixture = setup();
    const { conversation, stored } = seedMessage(fixture);
    corruptRow(fixture.db, sql, stored.id);

    const listError = errorOf(() => fixture.repos.messages.list(conversation.id, {}));
    const recentError = errorOf(() => fixture.repos.messages.listRecent(conversation.id, 5));

    expectCorrupt(listError, stored.id, column);
    expectCorrupt(recentError, stored.id, column);
  });

  it("reports corruption found while finalizing a message", () => {
    const fixture = setup();
    const { stored } = seedMessage(fixture, "streaming");
    corruptRow(
      fixture.db,
      `UPDATE messages SET provider_metadata_json = '["${SECRET}"]' WHERE id = ?`,
      stored.id,
    );

    const error = errorOf(() =>
      fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
        expected: "streaming",
        next: "complete",
      }),
    );

    expectCorrupt(error, stored.id, "provider_metadata_json");
  });

  it("rolls back a finalize whose result cannot be read back", () => {
    const fixture = setup();
    const { stored } = seedMessage(fixture, "streaming");
    corruptRow(fixture.db, `UPDATE messages SET created_at = '${SECRET}' WHERE id = ?`, stored.id);

    const error = errorOf(() =>
      fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
        expected: "streaming",
        next: "failed",
      }),
    );

    expectCorrupt(error, stored.id, "created_at");
    const row = fixture.db.prepare("SELECT status FROM messages WHERE id = ?").get(stored.id);
    expect(row?.["status"]).toBe("streaming");
  });
});

const DEEP_ROW_LEVELS = 1500;

describe("planted rows that are too deep or too large", () => {
  const deepText = `${"[".repeat(DEEP_ROW_LEVELS)}${"]".repeat(DEEP_ROW_LEVELS)}`;
  const deepContent = `{"role":"tool","toolCallId":"c","isError":false,"content":${deepText}}`;
  const oversizedText = (limit: number) => `{"k":"${"a".repeat(limit)}"}`;

  it("reports content nested far deeper than the cap as corrupt, not as a RangeError", () => {
    const fixture = setup();
    const { conversation, stored } = seedMessage(fixture);
    corruptRow(
      fixture.db,
      "UPDATE messages SET content_json = ? WHERE id = ?",
      deepContent,
      stored.id,
    );

    expectCorrupt(
      errorOf(() => fixture.repos.messages.list(conversation.id, {})),
      stored.id,
      "content_json",
    );
  });

  it("reports deeply nested provider metadata as corrupt", () => {
    const fixture = setup();
    const { conversation, stored } = seedMessage(fixture);
    corruptRow(
      fixture.db,
      "UPDATE messages SET provider_metadata_json = ? WHERE id = ?",
      `{"k":${deepText}}`,
      stored.id,
    );

    expectCorrupt(
      errorOf(() => fixture.repos.messages.listRecent(conversation.id, 5)),
      stored.id,
      "provider_metadata_json",
    );
  });

  it.each([
    ["content_json", MAX_MESSAGE_JSON_LENGTH],
    ["provider_metadata_json", MAX_METADATA_JSON_LENGTH],
  ])("rejects an oversized %s before parsing it", (column, limit) => {
    const fixture = setup();
    const { conversation, stored } = seedMessage(fixture);
    corruptRow(
      fixture.db,
      `UPDATE messages SET ${column} = ? WHERE id = ?`,
      oversizedText(limit),
      stored.id,
    );

    expectCorrupt(
      errorOf(() => fixture.repos.messages.list(conversation.id, {})),
      stored.id,
      column,
    );
  });
});

describe("rejected input never escapes as a raw error", () => {
  const status = (value: string) => value as MessageStatus;

  it("rejects a message with an extra property as invalid_message and stores nothing", () => {
    const fixture = setup();
    const conversation = fixture.repos.conversations.create({});
    const message = { ...userMessage("x"), extra: SECRET } as unknown as Message;

    const error = errorOf(() =>
      fixture.repos.messages.append({
        conversationId: conversation.id,
        message,
        status: "complete",
      }),
    );

    expect(error).toMatchObject({ code: "invalid_message" });
    expectNoLeak(error);
    expect(countRows(fixture.db, "messages")).toBe(0);
  });

  it.each([
    ["a wrong field type", { role: "system", content: 5 }],
    ["an unknown role", { role: SECRET, content: "x" }],
    ["a role of the wrong type", { role: 5, content: "x" }],
    ["a key named like the secret", { role: "system", content: "x", [SECRET]: 1 }],
    ["no object at all", null],
  ])("rejects %s as invalid_message without leaking", (_label, message) => {
    const fixture = setup();
    const conversation = fixture.repos.conversations.create({});

    const error = errorOf(() =>
      fixture.repos.messages.append({
        conversationId: conversation.id,
        message: message as unknown as Message,
        status: "complete",
      }),
    );

    expect(error).toMatchObject({ code: "invalid_message" });
    expectNoLeak(error);
    expect(countRows(fixture.db, "messages")).toBe(0);
  });

  it("rejects the secret as a status without leaking it", () => {
    const fixture = setup();
    const conversation = fixture.repos.conversations.create({});

    const error = errorOf(() =>
      fixture.repos.messages.append({
        conversationId: conversation.id,
        message: userMessage("x"),
        status: status(SECRET),
      }),
    );

    expect(error).toMatchObject({ code: "invalid_status" });
    expectNoLeak(error);
  });

  it("rejects a replacement with a secret key as invalid_message and keeps the row", () => {
    const fixture = setup();
    const { stored } = seedMessage(fixture, "streaming");
    const replacement = { ...userMessage("x"), [SECRET]: 1 } as unknown as Message;

    const error = errorOf(() =>
      fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
        expected: "streaming",
        next: "complete",
        message: replacement,
      }),
    );

    expect(error).toMatchObject({ code: "invalid_message" });
    expectNoLeak(error);
    expect(fixture.repos.messages.listRecent(stored.conversationId, 1)).toEqual([stored]);
  });

  it("rejects metadata that is not an object as invalid_message", () => {
    const fixture = setup();
    const conversation = fixture.repos.conversations.create({});

    const error = errorOf(() =>
      fixture.repos.messages.append({
        conversationId: conversation.id,
        message: userMessage("x"),
        status: "complete",
        providerMetadata: [SECRET] as never,
      }),
    );

    expect(error).toMatchObject({ code: "invalid_message" });
    expectNoLeak(error);
  });

  it("accepts every message the domain type allows, including empty ids and media types", () => {
    const fixture = setup();
    const conversation = fixture.repos.conversations.create({});
    const messages: Message[] = [
      { role: "tool", toolCallId: "", content: "", isError: false },
      { role: "user", content: [{ type: "image", reference: "", mediaType: "application/pdf" }] },
      {
        role: "assistant",
        content: [],
        toolCalls: [{ id: "", name: "", arguments: {} }],
      },
      systemMessage(""),
    ];

    for (const message of messages) {
      const stored = fixture.repos.messages.append({
        conversationId: conversation.id,
        message,
        status: "complete",
      });
      expect(stored.message).toEqual(message);
    }
    expect(fixture.repos.messages.list(conversation.id, {}).items.map((m) => m.message)).toEqual(
      messages,
    );
  });

  it("keeps the nesting cap below what SQLite json_valid and JSON.parse accept", () => {
    expect(MAX_JSON_DEPTH).toBeLessThan(DEEP_ROW_LEVELS);
  });
});

describe("corrupt conversation rows", () => {
  it.each(["created_at", "updated_at", "archived_at"])(
    "reports a bad %s without leaking it",
    (column) => {
      const fixture = setup();
      const { conversation } = seedMessage(fixture);
      corruptRow(
        fixture.db,
        `UPDATE conversations SET ${column} = '${SECRET}' WHERE id = ?`,
        conversation.id,
      );

      const getError = errorOf(() => fixture.repos.conversations.get(conversation.id));

      expectCorrupt(getError, conversation.id, column);
    },
  );

  it("reports a bad row found by list", () => {
    const fixture = setup();
    const { conversation } = seedMessage(fixture);
    corruptRow(
      fixture.db,
      `UPDATE conversations SET updated_at = '${SECRET}' WHERE id = ?`,
      conversation.id,
    );

    expectCorrupt(
      errorOf(() => fixture.repos.conversations.list({})),
      conversation.id,
      "updated_at",
    );
  });
});

describe("schema guarantees seen through the repositories", () => {
  it("refuses to delete a conversation that has messages", () => {
    const fixture = setup();
    const { conversation } = seedMessage(fixture);

    expect(() =>
      fixture.db.prepare("DELETE FROM conversations WHERE id = ?").run(conversation.id),
    ).toThrow(/FOREIGN KEY/);
    expect(fixture.repos.conversations.get(conversation.id)).not.toBeNull();
  });

  it("rejects a raw insert with an invalid status", () => {
    const fixture = setup();
    const { conversation } = seedMessage(fixture);

    expect(() =>
      fixture.db
        .prepare(
          `INSERT INTO messages (id, conversation_id, sequence, role, content_json, status, created_at)
           VALUES ('msg_raw', ?, 99, 'user', '{}', 'bogus', '2026-01-01T00:00:00.000Z')`,
        )
        .run(conversation.id),
    ).toThrow(/CHECK/);
  });

  it("rejects a duplicate (conversation_id, sequence)", () => {
    const fixture = setup();
    const { conversation } = seedMessage(fixture);

    expect(() =>
      fixture.db
        .prepare(
          `INSERT INTO messages (id, conversation_id, sequence, role, content_json, status, created_at)
           VALUES ('msg_raw', ?, 1, 'user', '{}', 'complete', '2026-01-01T00:00:00.000Z')`,
        )
        .run(conversation.id),
    ).toThrow(/UNIQUE/);
  });

  it("reports a missing conversation instead of a foreign key failure", () => {
    const fixture = setup();

    const error = errorOf(() =>
      fixture.repos.messages.append({
        conversationId: "conv_missing",
        message: userMessage("x"),
        status: "complete",
      }),
    );

    expect(error).toMatchObject({ code: "conversation_not_found" });
    expect(countRows(fixture.db, "messages")).toBe(0);
  });
});

describe("transitionStatus after an outside change", () => {
  it("returns stale when another writer already finalized the row", () => {
    const fixture = setup();
    const { stored } = seedMessage(fixture, "streaming");
    fixture.db.prepare("UPDATE messages SET status = 'cancelled' WHERE id = ?").run(stored.id);

    const result = fixture.repos.messages.transitionStatus(stored.conversationId, stored.id, {
      expected: "streaming",
      next: "complete",
      message: userMessage("late"),
    });

    expect(result).toEqual({ outcome: "stale", actualStatus: "cancelled" });
    const row = fixture.db.prepare("SELECT content_json FROM messages WHERE id = ?").get(stored.id);
    expect(row?.["content_json"]).toBe(JSON.stringify(stored.message));
  });
});

describe("tampered cursors", () => {
  function cursorOf(payload: unknown): string {
    return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  }

  it.each([
    ["a message cursor shape", { sequence: 1 }],
    ["an extra key", { updatedAt: "2026-01-01T00:00:00.000Z", id: "conv_x1", extra: 1 }],
    ["a bad timestamp", { updatedAt: "yesterday", id: "conv_x1" }],
    ["a wrong id prefix", { updatedAt: "2026-01-01T00:00:00.000Z", id: "msg_x1" }],
    ["a non-object", "text"],
  ])("rejects %s for conversations", (_label, payload) => {
    const { repos } = setup();

    expect(errorOf(() => repos.conversations.list({ cursor: cursorOf(payload) }))).toMatchObject({
      code: "invalid_cursor",
    });
  });

  it.each([
    ["zero", { sequence: 0 }],
    ["negative", { sequence: -3 }],
    ["fractional", { sequence: 1.5 }],
    ["a string", { sequence: "1" }],
    ["a conversation cursor shape", { updatedAt: "2026-01-01T00:00:00.000Z", id: "conv_x1" }],
    ["an extra key", { sequence: 1, extra: 1 }],
  ])("rejects %s for messages", (_label, payload) => {
    const { repos } = setup();
    const conversation = repos.conversations.create({});

    expect(
      errorOf(() => repos.messages.list(conversation.id, { cursor: cursorOf(payload) })),
    ).toMatchObject({ code: "invalid_cursor" });
  });

  it("rejects an oversized cursor", () => {
    const { repos } = setup();

    const cursor = "A".repeat(OVERSIZED_CURSOR_LENGTH);

    expect(errorOf(() => repos.conversations.list({ cursor }))).toMatchObject({
      code: "invalid_cursor",
    });
  });

  it("binds an id containing SQL text as a parameter", () => {
    const fixture = setup();
    fixture.repos.conversations.create({});
    const cursor = cursorOf({
      updatedAt: "2099-01-01T00:00:00.000Z",
      id: "conv_x'; DROP TABLE conversations; --",
    });

    const page = fixture.repos.conversations.list({ cursor });

    expect(page.items).toHaveLength(1);
    expect(countRows(fixture.db, "conversations")).toBe(1);
  });
});

describe("two connections to one database file", () => {
  it("assigns unique, contiguous sequences to alternating appends", () => {
    const fixture = setup();
    const second = openFileDatabase(fixture.path);
    const secondRepos = createSqliteChatRepositories(second, {
      clock: createTestClock(),
      ids: createTaggedIds("b"),
    });
    const conversation = fixture.repos.conversations.create({});

    for (let index = 0; index < APPENDS_PER_CONNECTION; index += 1) {
      for (const repos of [fixture.repos, secondRepos]) {
        repos.messages.append({
          conversationId: conversation.id,
          message: userMessage(`message ${String(index)}`),
          status: "complete",
        });
      }
    }

    expect(readSequences(fixture.db, conversation.id)).toEqual(
      Array.from({ length: APPENDS_PER_CONNECTION * 2 }, (_, index) => index + 1),
    );
  });

  it("fails an append while another connection holds the write lock, then recovers", () => {
    const fixture = setup();
    const impatient = openFileDatabase(fixture.path, SHORT_BUSY_TIMEOUT_MS);
    const impatientRepos = createSqliteChatRepositories(impatient, {
      clock: createTestClock(),
      ids: createTaggedIds("c"),
    });
    const conversation = fixture.repos.conversations.create({});
    fixture.db.exec("BEGIN IMMEDIATE");

    const error = errorOf(() =>
      impatientRepos.messages.append({
        conversationId: conversation.id,
        message: userMessage("blocked"),
        status: "complete",
      }),
    );
    fixture.db.exec("ROLLBACK");

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RepositoryError);
    expect(countRows(fixture.db, "messages")).toBe(0);
    const stored = impatientRepos.messages.append({
      conversationId: conversation.id,
      message: userMessage("after"),
      status: "complete",
    });
    expect(stored.sequence).toBe(1);
  });
});

describe("append atomicity", () => {
  it("leaves no message and no sequence gap when the conversation update fails", () => {
    const fixture = setup();
    const conversation = fixture.repos.conversations.create({});
    fixture.db.exec(
      `CREATE TRIGGER fail_conversation_update BEFORE UPDATE ON conversations
       BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
    );

    expect(() =>
      fixture.repos.messages.append({
        conversationId: conversation.id,
        message: userMessage("lost"),
        status: "complete",
      }),
    ).toThrow(/forced failure/);

    expect(countRows(fixture.db, "messages")).toBe(0);
    expect(fixture.db.isTransaction).toBe(false);
    fixture.db.exec("DROP TRIGGER fail_conversation_update");
    const stored = fixture.repos.messages.append({
      conversationId: conversation.id,
      message: userMessage("kept"),
      status: "complete",
    });
    expect(stored.sequence).toBe(1);
  });
});
