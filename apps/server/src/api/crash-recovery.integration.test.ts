import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiClient } from "@anton/api-client";
import { createSqliteChatRepositories, openDatabase } from "@anton/database";
import type { ApiClient } from "@anton/api-client";
import { FakeProvider } from "@anton/model-providers";
import { runDtoSchema } from "@anton/shared";
import type { RunDto } from "@anton/shared";
import type { RunStatus } from "@anton/domain";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SYSTEM_PROMPT } from "../application/chat-defaults.test-support.js";
import { textScript } from "../application/chat-test-harness.js";
import { createSystemClock } from "../clock/system-clock.js";
import { loadConfig } from "../config/load-config.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import { createLogger } from "../logging/create-logger.js";
import { loggerOptionsFor, startServer } from "../start-server.js";
import type { RunningServer } from "../start-server.js";
import { TRANSIENT_STATUSES_TO_SEED, seedRun } from "./run-seeding.test-support.js";

// The P3-01 gate: a server killed mid-run leaves a transient run behind, and the next start marks
// it `interrupted`. A crash is simulated with the real start path run twice over one database
// file, seeding the leftover state through the repositories between the two starts.

const TEST_TIMEOUT_MS = 20_000;
const LOOPBACK_HOST = "127.0.0.1";
const SETTLE_TIMEOUT_MS = 10_000;
const SETTLE_STEP_MS = 20;
const MAX_START_ATTEMPTS = 5;

interface Session {
  readonly baseUrl: string;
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

// The access policy needs the port before listening, so port 0 cannot be used. A free port found
// by a probe can be taken before the server binds it, so a bind failure retries on a new port.
async function startSession(databasePath: string, provider: FakeProvider): Promise<Session> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await findFreePort();
    const config = loadConfig({
      NODE_ENV: "test",
      ANTON_HOST: LOOPBACK_HOST,
      ANTON_PORT: String(port),
      ANTON_DATABASE_PATH: databasePath,
      ANTON_LOG_LEVEL: "silent",
    });
    try {
      const server = await startServer({
        systemPrompt: TEST_SYSTEM_PROMPT,
        config,
        modelProvider: provider,
        logger: createLogger(loggerOptionsFor(config)),
      });
      servers.push(server);
      const baseUrl = `http://${LOOPBACK_HOST}:${String(port)}`;
      return { baseUrl, client: createApiClient({ baseUrl }), server };
    } catch (error) {
      if (!isAddressInUse(error) || attempt >= MAX_START_ATTEMPTS) {
        throw error;
      }
    }
  }
}

function isAddressInUse(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EADDRINUSE";
}

async function stop(session: Session): Promise<void> {
  await session.server.close();
  servers.splice(servers.indexOf(session.server), 1);
}

// The client has no `getRun` yet (deferred), so the test reads the endpoint directly.
async function getRun(session: Session, runId: string): Promise<RunDto> {
  const response = await fetch(`${session.baseUrl}/api/v1/runs/${runId}`);
  expect(response.status).toBe(200);
  return runDtoSchema.parse(await response.json());
}

/**
 * What a killed process leaves behind: a run stuck in a transient status. The database is opened
 * only between two server runs, so no live process races the seed. Returns the run id.
 */
function leaveRunBehind(databasePath: string, conversationId: string, status: RunStatus): string {
  const database = openDatabase({ path: databasePath });
  try {
    const repositories = createSqliteChatRepositories(database, {
      clock: createSystemClock(),
      ids: createIdGenerator(),
    });
    return seedRun(repositories.runs, conversationId, status).id;
  } finally {
    database.close();
  }
}

async function waitForIdle(client: ApiClient, conversationId: string): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await client.getConversation(conversationId)).activeRunId === null) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_STEP_MS));
  }
  throw new Error("The run did not settle.");
}

describe("crash recovery of runs", { timeout: TEST_TIMEOUT_MS }, () => {
  it.each(TRANSIENT_STATUSES_TO_SEED)(
    "reports a run left in %s as interrupted after a restart, and the conversation accepts a message",
    async (leftoverStatus) => {
      const directory = mkdtempSync(join(tmpdir(), "anton-crash-"));
      directories.push(directory);
      const databasePath = join(directory, "anton.sqlite");

      const first = await startSession(databasePath, new FakeProvider());
      const { id: conversationId } = await first.client.createConversation();
      await stop(first);
      const leftover = leaveRunBehind(databasePath, conversationId, leftoverStatus);

      const provider = new FakeProvider();
      provider.enqueue(textScript("back again"));
      const second = await startSession(databasePath, provider);

      const after = await getRun(second, leftover);
      expect(after.status).toBe("interrupted");
      expect(after.completedAt).not.toBeNull();
      expect(after.error).toBeNull();
      expect(after.usage).toBeNull();
      expect((await second.client.getConversation(conversationId)).activeRunId).toBeNull();

      const sent = await second.client.sendMessage(conversationId, "still there?");
      expect(sent.runId).not.toBe(leftover);
      await waitForIdle(second.client, conversationId);
      expect((await getRun(second, sent.runId)).status).toBe("completed");
      // History is intact: the interrupted run is still readable next to the new one.
      expect((await getRun(second, leftover)).status).toBe("interrupted");
    },
  );

  it("leaves a finished run untouched across a restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "anton-crash-"));
    directories.push(directory);
    const databasePath = join(directory, "anton.sqlite");
    const provider = new FakeProvider();
    provider.enqueue(textScript("done"));

    const first = await startSession(databasePath, provider);
    const { id: conversationId } = await first.client.createConversation();
    const { runId } = await first.client.sendMessage(conversationId, "hello");
    await waitForIdle(first.client, conversationId);
    const before = await getRun(first, runId);
    expect(before.status).toBe("completed");
    await stop(first);

    const second = await startSession(databasePath, new FakeProvider());

    expect(await getRun(second, runId)).toEqual(before);
  });
});
