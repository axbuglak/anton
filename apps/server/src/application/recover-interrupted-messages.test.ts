import {
  createSqliteChatRepositories,
  migrateDatabase,
  openDatabase,
  type SqliteDatabase,
} from "@anton/database";
import {
  createInMemoryChatRepositories,
  userMessage,
  type ChatRepositories,
  type ChatRepositoryDeps,
} from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { createSystemClock } from "../clock/system-clock.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { recoverInterruptedMessages } from "./recover-interrupted-messages.js";

const SECRET_TEXT = "SECRET-draft-text-must-not-be-logged";

const openDatabases: SqliteDatabase[] = [];

afterEach(() => {
  for (const db of openDatabases.splice(0)) {
    db.close();
  }
});

function createSqliteRepositories(deps: ChatRepositoryDeps): ChatRepositories {
  const db = openDatabase({ path: ":memory:" });
  openDatabases.push(db);
  migrateDatabase(db);
  return createSqliteChatRepositories(db, deps);
}

function createLoggerWithLines() {
  const lines: string[] = [];
  const logger = createLogger({ level: "info" }, { write: (line) => lines.push(line) });
  return { logger, lines };
}

describe.each([
  ["sqlite", createSqliteRepositories],
  ["in-memory", createInMemoryChatRepositories],
])("recoverInterruptedMessages (%s)", (_name, makeRepositories) => {
  function setup() {
    return makeRepositories({ clock: createSystemClock(), ids: createIdGenerator() });
  }

  it("returns the count and logs it once, without message content", () => {
    const repos = setup();
    const conversation = repos.conversations.create({});
    for (const status of ["streaming", "streaming", "complete"] as const) {
      repos.messages.append({
        conversationId: conversation.id,
        message: userMessage(SECRET_TEXT),
        status,
      });
    }
    const { logger, lines } = createLoggerWithLines();

    const recovered = recoverInterruptedMessages(repos.messages, logger);

    expect(recovered).toBe(2);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ recovered: 2 });
    expect(lines.join("")).not.toContain(SECRET_TEXT);
  });

  it("logs a count of zero when nothing was interrupted", () => {
    const { logger, lines } = createLoggerWithLines();

    const recovered = recoverInterruptedMessages(setup().messages, logger);

    expect(recovered).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ recovered: 0 });
  });
});
