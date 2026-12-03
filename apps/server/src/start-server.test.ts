import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildDevScript, createScriptedFakeProvider } from "./dev/scripted-fake-provider.js";
import { openDatabase } from "@anton/database";
import { loadConfig } from "./config/load-config.js";
import { modelIdOf } from "./providers/create-model-provider.js";
import { createLogger } from "./logging/create-logger.js";
import { loggerOptionsFor, startServer } from "./start-server.js";
import type { RunningServer } from "./start-server.js";
import { parseWireEvents } from "./sse/sse-test-client.test-support.js";

const LOOPBACK_HOST = "127.0.0.1";
const JSON_HEADERS = { "content-type": "application/json" };
const FAST_CHUNK_DELAY_MS = 1;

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

interface StartOptions {
  readonly withModel: boolean;
  readonly gatewayEnv?: Record<string, string>;
  readonly modelId?: string | null;
}

async function start(withModelOrOptions: boolean | StartOptions): Promise<{
  readonly baseUrl: string;
  readonly databasePath: string;
  readonly server: RunningServer;
}> {
  const { withModel, gatewayEnv, modelId }: StartOptions =
    typeof withModelOrOptions === "boolean"
      ? { withModel: withModelOrOptions }
      : withModelOrOptions;
  const directory = mkdtempSync(join(tmpdir(), "anton-start-server-"));
  directories.push(directory);
  const databasePath = join(directory, "anton.sqlite");
  const port = await findFreePort();
  const config = loadConfig({
    NODE_ENV: "test",
    ANTON_HOST: LOOPBACK_HOST,
    ANTON_PORT: String(port),
    ANTON_DATABASE_PATH: databasePath,
    ANTON_LOG_LEVEL: "silent",
    ...gatewayEnv,
  });
  const server = await startServer({
    config,
    modelProvider: withModel
      ? createScriptedFakeProvider(buildDevScript(FAST_CHUNK_DELAY_MS))
      : undefined,
    logger: createLogger(loggerOptionsFor(config)),
    ...(modelId === undefined ? {} : { modelId }),
  });
  servers.push(server);
  return { baseUrl: `http://${LOOPBACK_HOST}:${String(port)}`, databasePath, server };
}

const GATEWAY_ENV = {
  MODEL_PROVIDER: "ibm-gateway",
  IBM_GATEWAY_BASE_URL: "https://gateway.example.test/",
  IBM_GATEWAY_API_KEY: "sk-fake-gateway-key-do-not-leak",
  IBM_GATEWAY_MODEL: "configured-model",
};

/** Sends one message, waits for the run to end, closes the server and reads the stored model id. */
async function storedModelIdAfterOneRun(options: StartOptions): Promise<string | null> {
  const { baseUrl, databasePath, server } = await start(options);
  const created = await fetch(`${baseUrl}/api/v1/conversations`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: "{}",
  });
  const { id } = (await created.json()) as { id: string };
  const sent = await fetch(`${baseUrl}/api/v1/conversations/${id}/messages`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ text: "hello" }),
  });
  const { runId } = (await sent.json()) as { runId: string };
  await (await fetch(`${baseUrl}/api/v1/runs/${runId}/events`)).text();
  await server.close();
  servers.pop();

  const database = openDatabase({ path: databasePath });
  try {
    const row = database.prepare("SELECT model_id FROM runs WHERE id = ?").get(runId);
    return (row?.["model_id"] as string | null | undefined) ?? null;
  } finally {
    database.close();
  }
}

describe("startServer", () => {
  it("records no model id for an injected provider, even when the env holds gateway settings", async () => {
    // The dev fake runs with whatever .env the developer has: the real model must not be claimed.
    expect(await storedModelIdAfterOneRun({ withModel: true, gatewayEnv: GATEWAY_ENV })).toBeNull();
  });

  it("records the configured model id when the entry passes it for the real gateway path", async () => {
    const config = loadConfig({ ...GATEWAY_ENV });

    const stored = await storedModelIdAfterOneRun({
      withModel: true,
      gatewayEnv: GATEWAY_ENV,
      modelId: modelIdOf(config.gateway),
    });

    expect(stored).toBe("configured-model");
  });

  it("serves create, send and stream over HTTP, then closes the database", async () => {
    const { baseUrl, databasePath, server } = await start(true);

    const created = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ title: "Wiring" }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const sent = await fetch(`${baseUrl}/api/v1/conversations/${id}/messages`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ text: "hello" }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };

    const stream = await fetch(`${baseUrl}/api/v1/runs/${runId}/events`);
    const events = parseWireEvents(await stream.text());
    expect(events.at(-1)?.type).toBe("run.completed");

    const messages = await fetch(`${baseUrl}/api/v1/conversations/${id}/messages`);
    const page = (await messages.json()) as { items: { role: string; status: string }[] };
    expect(page.items.map((item) => item.role)).toEqual(["user", "assistant"]);

    await server.close();
    servers.pop();
    // SQLite deletes its -wal file when the last connection closes.
    expect(existsSync(`${databasePath}-wal`)).toBe(false);
    await expect(fetch(`${baseUrl}/api/v1/health`)).rejects.toThrow();
  });

  it("answers 503 model_unavailable for a send when no provider is configured", async () => {
    const { baseUrl } = await start(false);
    const created = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    const { id } = (await created.json()) as { id: string };

    const sent = await fetch(`${baseUrl}/api/v1/conversations/${id}/messages`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ text: "hello" }),
    });

    expect(sent.status).toBe(503);
    expect(((await sent.json()) as { error: { code: string } }).error.code).toBe(
      "model_unavailable",
    );
  });

  it("rejects a foreign Host header", async () => {
    const { baseUrl } = await start(false);
    const url = new URL("/api/v1/health", baseUrl);

    const status = await new Promise<number>((resolve, reject) => {
      http
        .get(
          {
            host: LOOPBACK_HOST,
            port: url.port,
            path: url.pathname,
            headers: { host: "evil.example" },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        )
        .on("error", reject);
    });

    expect(status).toBe(403);
  });
});
