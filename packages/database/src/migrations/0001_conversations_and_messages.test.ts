import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../open-database.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { migrateDatabase } from "./migrate-database.js";

const TIMESTAMP = "2026-03-04T05:06:07.089Z";

let db: SqliteDatabase;

beforeEach(() => {
  db = openDatabase({ path: ":memory:" });
  migrateDatabase(db);
});

afterEach(() => {
  db.close();
});

type Overrides = Record<string, string | number | null>;

function insertConversation(overrides: Overrides = {}): void {
  const row = {
    id: "conv_1",
    title: "Title",
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    archived_at: null,
    ...overrides,
  };
  db.prepare(
    "INSERT INTO conversations (id, title, created_at, updated_at, archived_at) VALUES (:id, :title, :created_at, :updated_at, :archived_at)",
  ).run(row);
}

function insertMessage(overrides: Overrides = {}): void {
  const row = {
    id: "msg_1",
    conversation_id: "conv_1",
    sequence: 1,
    role: "user",
    content_json: '{"text":"hi"}',
    provider_metadata_json: null,
    status: "complete",
    created_at: TIMESTAMP,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO messages (id, conversation_id, sequence, role, content_json, provider_metadata_json, status, created_at)
     VALUES (:id, :conversation_id, :sequence, :role, :content_json, :provider_metadata_json, :status, :created_at)`,
  ).run(row);
}

describe("migration 0001 schema", () => {
  beforeEach(() => {
    insertConversation();
  });

  it("accepts valid rows", () => {
    insertMessage({ provider_metadata_json: '{"model":"x"}' });
    insertMessage({ id: "msg_2", sequence: 2, role: "assistant", status: "streaming" });
    insertConversation({ id: "conv_2", archived_at: TIMESTAMP });

    expect(db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 2 });
  });

  it("accepts valid ISO timestamps and a NULL archived_at", () => {
    insertConversation({
      id: "conv_2",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-12-31T23:59:59.999Z",
    });
    insertMessage({ created_at: "2026-02-28T12:00:00.000Z" });

    expect(db.prepare("SELECT COUNT(*) AS n FROM conversations").get()).toEqual({ n: 2 });
  });

  it("rejects a message whose conversation does not exist", () => {
    expect(() => {
      insertMessage({ conversation_id: "conv_missing" });
    }).toThrow(/FOREIGN KEY/);
  });

  it("refuses to delete a conversation that has messages", () => {
    insertMessage();

    expect(() => {
      db.exec("DELETE FROM conversations WHERE id = 'conv_1'");
    }).toThrow(/FOREIGN KEY/);
  });

  it.each([
    [
      "conversation id prefix",
      () => {
        insertConversation({ id: "msg_1" });
      },
    ],
    [
      "conversation created_at shape",
      () => {
        insertConversation({ id: "conv_9", created_at: "yesterday" });
      },
    ],
    [
      "conversation updated_at without milliseconds",
      () => {
        insertConversation({ id: "conv_9", updated_at: "2026-03-04T05:06:07Z" });
      },
    ],
    [
      "conversation archived_at shape",
      () => {
        insertConversation({ id: "conv_9", archived_at: "x" });
      },
    ],
    [
      "message id prefix",
      () => {
        insertMessage({ id: "conv_1" });
      },
    ],
    [
      "role",
      () => {
        insertMessage({ role: "robot" });
      },
    ],
    [
      "status",
      () => {
        insertMessage({ status: "pending" });
      },
    ],
    [
      "message created_at shape",
      () => {
        insertMessage({ created_at: "2026-03-04 05:06:07" });
      },
    ],
    [
      "content_json",
      () => {
        insertMessage({ content_json: "{not json" });
      },
    ],
    [
      "provider_metadata_json",
      () => {
        insertMessage({ provider_metadata_json: "{not json" });
      },
    ],
    [
      "sequence zero",
      () => {
        insertMessage({ sequence: 0 });
      },
    ],
    [
      "conversation id without a suffix",
      () => {
        insertConversation({ id: "conv_" });
      },
    ],
    [
      "message id without a suffix",
      () => {
        insertMessage({ id: "msg_" });
      },
    ],
    [
      "null conversation id",
      () => {
        insertConversation({ id: null });
      },
    ],
    [
      "null message id",
      () => {
        insertMessage({ id: null });
      },
    ],
    [
      "impossible conversation created_at",
      () => {
        insertConversation({ id: "conv_9", created_at: "9999-99-99T99:99:99.999Z" });
      },
    ],
    [
      "impossible conversation updated_at",
      () => {
        insertConversation({ id: "conv_9", updated_at: "2026-02-30T00:00:00.000Z" });
      },
    ],
    [
      "impossible conversation archived_at",
      () => {
        insertConversation({ id: "conv_9", archived_at: "2026-13-01T00:00:00.000Z" });
      },
    ],
    [
      "impossible message created_at",
      () => {
        insertMessage({ created_at: "9999-99-99T99:99:99.999Z" });
      },
    ],
    [
      "fractional sequence",
      () => {
        insertMessage({ sequence: 1.5 });
      },
    ],
    [
      "null content_json",
      () => {
        insertMessage({ content_json: null });
      },
    ],
  ])("rejects a bad %s", (_label, insert) => {
    expect(insert).toThrow(/CHECK constraint|NOT NULL/);
  });

  it("rejects a duplicate sequence in one conversation but allows it in another", () => {
    insertMessage();
    expect(() => {
      insertMessage({ id: "msg_2" });
    }).toThrow(/UNIQUE/);

    insertConversation({ id: "conv_2" });
    insertMessage({ id: "msg_3", conversation_id: "conv_2" });
  });

  it("indexes only active conversations by recency", () => {
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM conversations WHERE archived_at IS NULL ORDER BY updated_at DESC",
      )
      .all()
      .map((row) => String(row["detail"]))
      .join(" ");

    expect(plan).toContain("conversations_active_by_updated_at");
  });
});
