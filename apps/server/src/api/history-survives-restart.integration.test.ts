import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiClient } from "@anton/api-client";
import type { ApiClient } from "@anton/api-client";
import type { AntonEvent } from "@anton/shared";
import { FakeProvider } from "@anton/model-providers";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SYSTEM_PROMPT } from "../application/chat-defaults.test-support.js";
import { textScript } from "../application/chat-test-harness.js";
import { loadConfig } from "../config/load-config.js";
import { createLogger } from "../logging/create-logger.js";
import { loggerOptionsFor, startServer } from "../start-server.js";
import type { RunningServer } from "../start-server.js";

// The Phase 2 gate: history survives a backend restart. The real start path runs twice over one
// database file, like stopping and starting `pnpm start`.

const TEST_TIMEOUT_MS = 15_000;
const LOOPBACK_HOST = "127.0.0.1";
const MAX_SETTLE_ATTEMPTS = 200;
const SETTLE_STEP_MS = 10;

interface Session {
  readonly client: ApiClient;
  readonly server: RunningServer;
}

const directories: string[] = [];
const servers: RunningServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** The access policy needs the exact port up front, so ask the OS for a free one and release it. */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, LOOPBACK_HOST, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

async function startSession(databasePath: string, provider: FakeProvider): Promise<Session> {
  const port = await findFreePort();
  const config = loadConfig({
    NODE_ENV: "test",
    ANTON_HOST: LOOPBACK_HOST,
    ANTON_PORT: String(port),
    ANTON_DATABASE_PATH: databasePath,
    ANTON_LOG_LEVEL: "silent",
  });
  const server = await startServer({
    systemPrompt: TEST_SYSTEM_PROMPT,
    config,
    modelProvider: provider,
    logger: createLogger(loggerOptionsFor(config)),
  });
  servers.push(server);
  const client = createApiClient({ baseUrl: `http://${LOOPBACK_HOST}:${String(port)}` });
  return { client, server };
}

async function stop(session: Session): Promise<void> {
  await session.server.close();
  servers.splice(servers.indexOf(session.server), 1);
}

/** Reads the run to its terminal event, then waits until the conversation holds no active run. */
async function completeRun(client: ApiClient, conversationId: string, text: string): Promise<void> {
  const { runId } = await client.sendMessage(conversationId, text);
  const events: AntonEvent[] = [];
  // Draining is the point: the stream ends after the terminal event.
  for await (const event of client.streamRunEvents(runId)) {
    events.push(event);
  }
  expect(events.at(-1)?.type).toBe("run.completed");
  for (let attempt = 0; attempt < MAX_SETTLE_ATTEMPTS; attempt += 1) {
    if ((await client.getConversation(conversationId)).activeRunId === null) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_STEP_MS));
  }
  throw new Error("The run did not settle.");
}

async function snapshot(client: ApiClient, conversationId: string) {
  return {
    conversations: (await client.listConversations()).items,
    messages: (await client.listMessages(conversationId)).items,
  };
}

describe("history survives a restart", { timeout: TEST_TIMEOUT_MS }, () => {
  it("lists the same conversations and messages after the server restarts on the same file", async () => {
    const directory = mkdtempSync(join(tmpdir(), "anton-restart-"));
    directories.push(directory);
    const databasePath = join(directory, "anton.sqlite");
    const provider = new FakeProvider();
    provider.enqueue(textScript("Hello ", "there"));

    const first = await startSession(databasePath, provider);
    const { id } = await first.client.createConversation();
    await completeRun(first.client, id, "Remember this question");
    const before = await snapshot(first.client, id);
    await stop(first);

    const second = await startSession(databasePath, new FakeProvider());
    const after = await snapshot(second.client, id);

    expect(after).toEqual(before);
    expect(after.conversations.map((item) => item.title)).toEqual(["Remember this question"]);
    expect(after.messages.map((message) => message.text)).toEqual([
      "Remember this question",
      "Hello there",
    ]);
    expect(after.messages.map((message) => message.status)).toEqual(["complete", "complete"]);
  });
});
