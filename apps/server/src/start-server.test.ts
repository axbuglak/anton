import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SYSTEM_PROMPT } from "./application/chat-defaults.test-support.js";
import { buildDevScript, createScriptedFakeProvider } from "./dev/scripted-fake-provider.js";
import { openDatabase } from "@anton/database";
import { FakeProvider, UnavailableError } from "@anton/model-providers";
import type { ModelProvider } from "@anton/model-providers";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import { z } from "zod";
import type { ToolRegistry } from "@anton/tool-registry";
import { PolicyConfigError } from "@anton/policy";
import { createNativeToolRegistry } from "./tools/native-tools.js";
import { createSystemEchoTool } from "./tools/system-echo.js";
import { textScript } from "./application/chat-test-harness.js";
import { loadConfig } from "./config/load-config.js";
import { modelIdOf } from "./providers/create-model-provider.js";
import { createLogger } from "./logging/create-logger.js";
import type { Logger } from "./logging/logger.js";
import {
  EXTERNAL_EVENT_DEFINITIONS,
  createConfiguredRedactor,
  loggerOptionsFor,
  startServer,
} from "./start-server.js";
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
  readonly provider?: ModelProvider;
  readonly toolRegistry?: ToolRegistry;
  /** Extra environment for the config, such as the agent limits. */
  readonly env?: Record<string, string>;
  /** Replaces the silent logger, to read what the server logs. */
  readonly logger?: Logger;
}

async function start(withModelOrOptions: boolean | StartOptions): Promise<{
  readonly baseUrl: string;
  readonly databasePath: string;
  readonly server: RunningServer;
}> {
  const { withModel, gatewayEnv, modelId, provider, toolRegistry, env, logger }: StartOptions =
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
    ...env,
  });
  const server = await startServer({
    systemPrompt: TEST_SYSTEM_PROMPT,
    config,
    modelProvider:
      provider ??
      (withModel ? createScriptedFakeProvider(buildDevScript(FAST_CHUNK_DELAY_MS)) : undefined),
    logger: logger ?? createLogger(loggerOptionsFor(config)),
    ...(modelId === undefined ? {} : { modelId }),
    ...(toolRegistry === undefined ? {} : { toolRegistry }),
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

/** Creates a conversation, sends one message and reads the run's stream to its end. */
async function sendAndWait(baseUrl: string, text: string): Promise<void> {
  const created = await fetch(`${baseUrl}/api/v1/conversations`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: "{}",
  });
  const { id } = (await created.json()) as { id: string };
  const sent = await fetch(`${baseUrl}/api/v1/conversations/${id}/messages`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ text }),
  });
  const { runId } = (await sent.json()) as { runId: string };
  await (await fetch(`${baseUrl}/api/v1/runs/${runId}/events`)).text();
}

// Registered by the composition root without any vault (ADR-0053); sorted like the offered list.
const SCHEDULE_TOOLS = [
  "schedule.cancel",
  "schedule.create",
  "schedule.list",
  "schedule.pause",
  "schedule.resume",
];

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

  it("offers only memory.search when the registry starts empty, as in production", async () => {
    const provider = new FakeProvider().enqueue(textScript("ok"));
    const { baseUrl } = await start({
      withModel: true,
      provider,
      toolRegistry: createToolRegistry(),
    });

    await sendAndWait(baseUrl, "hello");

    expect(provider.requests).toHaveLength(1);
    // memory.search is registered by the composition root (ADR-0034); memory.remember is opt-in.
    expect(provider.requests[0]?.tools?.map((tool) => tool.name)).toEqual([
      "memory.search",
      ...SCHEDULE_TOOLS,
    ]);
  });

  it("offers a registered tool to the model", async () => {
    const provider = new FakeProvider().enqueue(textScript("ok"));
    const toolRegistry = createToolRegistry();
    toolRegistry.register(createSystemEchoTool());
    const { baseUrl } = await start({ withModel: true, provider, toolRegistry });

    await sendAndWait(baseUrl, "hello");

    expect(provider.requests[0]?.tools?.map((tool) => tool.name).sort()).toEqual([
      "memory.search",
      ...SCHEDULE_TOOLS,
      "system.echo",
    ]);
  });

  it("caps the offered tools at ANTON_TOOLS_MAX_OFFERED and offers search_tools when some are hidden", async () => {
    const provider = new FakeProvider().enqueue(textScript("ok"));
    const toolRegistry = createToolRegistry();
    toolRegistry.register(createSystemEchoTool());
    for (const id of ["dev.second", "dev.third"]) {
      toolRegistry.register(
        defineTool({
          id,
          description: "Extra test tool.",
          input: z.strictObject({}),
          timeoutMs: 1_000,
          permissions: [],
          risk: "low",
          execute: () => Promise.resolve({}),
        }),
      );
    }
    const { baseUrl } = await start({
      withModel: true,
      provider,
      toolRegistry,
      env: { ANTON_TOOLS_MAX_OFFERED: "2" },
    });

    await sendAndWait(baseUrl, "hello");

    const names = provider.requests[0]?.tools?.map((tool) => tool.name) ?? [];
    expect(names.length).toBeLessThanOrEqual(2);
    expect(names).toContain("search_tools");
  });

  it("applies the configured agent limits even when no tool registry is passed", async () => {
    // A transient failure before any output is retried only when the limit reaches the loop.
    const provider = new FakeProvider()
      .enqueue([{ type: "error", error: new UnavailableError("down") }])
      .enqueue(textScript("back"));
    const { baseUrl } = await start({
      withModel: true,
      provider,
      env: { ANTON_AGENT_MAX_TRANSIENT_RETRIES: "1" },
    });

    await sendAndWait(baseUrl, "hello");

    expect(provider.requests).toHaveLength(2);
  });

  it("applies the configured per-run result budget to tool results", async () => {
    const provider = new FakeProvider()
      .enqueue([
        {
          type: "tool-call-complete",
          toolCall: { id: "call_1", name: "system.echo", arguments: { text: "hello" } },
        },
        { type: "done", finishReason: "tool_calls" },
      ])
      .enqueue(textScript("done"));
    const toolRegistry = createToolRegistry();
    toolRegistry.register(createSystemEchoTool());
    const { baseUrl } = await start({
      withModel: true,
      provider,
      toolRegistry,
      // The smallest budget the config accepts: the tool result cannot fit into it.
      env: { ANTON_RUN_RESULT_BUDGET_CHARS: "1" },
    });

    await sendAndWait(baseUrl, "hello");

    const toolMessage = provider.requests[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.content).toContain("[result omitted: run output budget reached]");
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

describe("createConfiguredRedactor", () => {
  const GATEWAY_KEY = "gateway-key-" + "k".repeat(20);
  const EXTRA_LITERAL = "extra-literal-" + "e".repeat(12);

  it("masks the gateway key and the configured literals", () => {
    const config = loadConfig({
      MODEL_PROVIDER: "ibm-gateway",
      IBM_GATEWAY_BASE_URL: "https://gateway.example.test/",
      IBM_GATEWAY_API_KEY: GATEWAY_KEY,
      IBM_GATEWAY_MODEL: "m",
      ANTON_REDACTION_LITERALS: EXTRA_LITERAL,
    });

    const redact = createConfiguredRedactor(config);

    expect(redact(`a ${GATEWAY_KEY} b ${EXTRA_LITERAL} c`)).toBe("a [REDACTED] b [REDACTED] c");
  });

  it("masks only the configured literals when no gateway is configured", () => {
    const redact = createConfiguredRedactor(
      loadConfig({ ANTON_REDACTION_LITERALS: EXTRA_LITERAL }),
    );

    expect(redact(`x ${EXTRA_LITERAL} ${GATEWAY_KEY}`)).toBe(`x [REDACTED] ${GATEWAY_KEY}`);
  });

  it("masks the key in a request that reaches the provider, end to end", async () => {
    const provider = new FakeProvider().enqueue(textScript("ok"));
    const { baseUrl } = await start({
      withModel: true,
      provider,
      gatewayEnv: { ...GATEWAY_ENV, IBM_GATEWAY_API_KEY: GATEWAY_KEY },
    });

    await sendAndWait(baseUrl, `please keep ${GATEWAY_KEY} safe`);

    const sent = JSON.stringify(provider.requests[0]);
    expect(sent).not.toContain(GATEWAY_KEY);
    expect(sent).toContain("[REDACTED]");
  });
});

describe("startServer context warning", () => {
  it("warns with counts when the budgets may exceed the model window, and not by default", async () => {
    const lines: string[] = [];
    const config = (extra: Record<string, string>) =>
      loadConfig({ NODE_ENV: "test", ANTON_LOG_LEVEL: "warn", ...extra });
    const logger = createLogger(loggerOptionsFor(config({})), {
      write: (line) => lines.push(line),
    });

    const first = await start({ withModel: false, env: {}, logger });
    await first.server.close();
    servers.pop();
    expect(lines.join("\n")).not.toContain("may exceed the model window");

    const second = await start({
      withModel: false,
      logger,
      env: { ANTON_CONTEXT_BUDGET_TOKENS: "500000", ANTON_RUN_RESULT_BUDGET_CHARS: "2000000" },
    });
    await second.server.close();
    servers.pop();
    const warning = lines.find((line) => line.includes("may exceed the model window"));
    expect(JSON.parse(warning ?? "{}")).toMatchObject({
      budgetTokens: 500_000,
      runResultBudgetChars: 2_000_000,
      assumedWindowTokens: 200_000,
    });
  });
});

describe("startServer vault tools", () => {
  function vaultDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "anton-start-vault-"));
    directories.push(directory);
    writeFileSync(join(directory, "Note.md"), "# Note\n\nhello");
    return directory;
  }

  async function offeredTools(env: Record<string, string>): Promise<readonly string[]> {
    const provider = new FakeProvider().enqueue(textScript("ok"));
    const { baseUrl } = await start({
      withModel: true,
      provider,
      toolRegistry: createNativeToolRegistry("test"),
      env,
    });
    await sendAndWait(baseUrl, "hello");
    return (provider.requests[0]?.tools ?? []).map((tool) => tool.name).sort();
  }

  it("offers the vault tools when a vault is configured", async () => {
    const names = await offeredTools({
      OBSIDIAN_VAULT_PATH: vaultDirectory(),
      OBSIDIAN_WATCH: "false",
    });
    expect(names).toEqual([
      "memory.search",
      "obsidian.read",
      "obsidian.search",
      ...SCHEDULE_TOOLS,
      "system.get_time",
    ]);
  });

  it("has no vault tools without a vault, and still starts", async () => {
    expect(await offeredTools({})).toEqual(["memory.search", ...SCHEDULE_TOOLS, "system.get_time"]);
  });

  it("has no vault tools when the configured vault cannot be opened", async () => {
    const missing = join(tmpdir(), "anton-no-such-vault-dir");
    expect(await offeredTools({ OBSIDIAN_VAULT_PATH: missing })).toEqual([
      "memory.search",
      ...SCHEDULE_TOOLS,
      "system.get_time",
    ]);
  });

  it("registers memory.remember only with the opt-in switch", async () => {
    expect(await offeredTools({})).not.toContain("memory.remember");
    // Offered, because an approved call can hold memory.write for itself (ADR-0039). It is never
    // part of the run's blanket grant, so it still cannot run without an approval.
    expect(await offeredTools({ MEMORY_REMEMBER_ENABLED: "true" })).toContain("memory.remember");
  });

  it("a failed start leaves no approval sweep timer behind", async () => {
    const directory = mkdtempSync(join(tmpdir(), "anton-start-timer-"));
    directories.push(directory);
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, LOOPBACK_HOST, resolve));
    const { port } = blocker.address() as AddressInfo;
    const created: NodeJS.Timeout[] = [];
    const cleared: unknown[] = [];
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const timer = realSet(...args);
      created.push(timer);
      return timer;
    }) as typeof setInterval;
    globalThis.clearInterval = (timer: Parameters<typeof clearInterval>[0]) => {
      cleared.push(timer);
      realClear(timer);
    };
    try {
      const config = loadConfig({
        NODE_ENV: "test",
        ANTON_HOST: LOOPBACK_HOST,
        ANTON_PORT: String(port),
        ANTON_DATABASE_PATH: join(directory, "anton.sqlite"),
        ANTON_LOG_LEVEL: "silent",
      });
      await expect(
        startServer({
          config,
          modelProvider: new FakeProvider(),
          logger: createLogger(loggerOptionsFor(config)),
          systemPrompt: TEST_SYSTEM_PROMPT,
          toolRegistry: createNativeToolRegistry("test"),
        }),
      ).rejects.toThrow();
      const sweeps = created.filter((timer) => cleared.includes(timer));
      // Every interval this start created was cleared by the failed-start path.
      expect(sweeps.length).toBe(created.length);
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it("releases the database and the vault when start-up fails after the vault opened", async () => {
    const directory = mkdtempSync(join(tmpdir(), "anton-start-fail-"));
    directories.push(directory);
    const databasePath = join(directory, "anton.sqlite");
    // The port is taken, so listen fails after the memory service and the chat services exist.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, LOOPBACK_HOST, resolve));
    const { port } = blocker.address() as AddressInfo;
    try {
      const config = loadConfig({
        NODE_ENV: "test",
        ANTON_HOST: LOOPBACK_HOST,
        ANTON_PORT: String(port),
        ANTON_DATABASE_PATH: databasePath,
        ANTON_LOG_LEVEL: "silent",
        OBSIDIAN_VAULT_PATH: vaultDirectory(),
        OBSIDIAN_WATCH: "true",
      });
      await expect(
        startServer({
          config,
          modelProvider: undefined,
          logger: createLogger(loggerOptionsFor(config)),
          systemPrompt: TEST_SYSTEM_PROMPT,
          toolRegistry: createNativeToolRegistry("test"),
        }),
      ).rejects.toThrow();
      // The database was closed (its -wal file is gone). The watcher starts only after listen,
      // so a listen failure never opens one: nothing is left running.
      expect(existsSync(`${databasePath}-wal`)).toBe(false);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

describe("startServer policy file", () => {
  function writePolicy(content: string): string {
    const directory = mkdtempSync(join(tmpdir(), "anton-start-policy-"));
    directories.push(directory);
    const path = join(directory, "policy.json");
    writeFileSync(path, content);
    return path;
  }

  it("starts with a valid policy file", async () => {
    const { baseUrl } = await start({
      withModel: true,
      env: { ANTON_POLICY_FILE: writePolicy('{"version":1,"mediumRisk":"deny"}') },
    });

    expect((await fetch(`${baseUrl}/api/v1/health`)).status).toBe(200);
  });

  it.each([
    ["a missing file", () => join(tmpdir(), "anton-no-such-start-policy.json")],
    ["invalid JSON", () => writePolicy("{")],
    ["an unknown key", () => writePolicy('{"version":1,"typo":1}')],
  ])("refuses to start with %s and leaves nothing listening", async (_name, makePath) => {
    const port = await findFreePort();

    await expect(
      start({ withModel: true, env: { ANTON_POLICY_FILE: makePath(), ANTON_PORT: String(port) } }),
    ).rejects.toBeInstanceOf(PolicyConfigError);
    await expect(fetch(`http://${LOOPBACK_HOST}:${String(port)}/api/v1/health`)).rejects.toThrow();
  });

  it("registers no tool the model could use to read or change policy", () => {
    const ids = createNativeToolRegistry("production")
      .list()
      .map((tool) => tool.id);

    expect(ids.filter((id) => /polic|permission|approv/i.test(id))).toEqual([]);
  });
});

describe("startServer with Home Assistant and Telegram together", () => {
  // Both point at loopback ports nothing listens on, so no real service is contacted. Both register
  // their external event types with ONE dispatcher: a merge that kept only one set would still
  // compile and would silently drop the other integration's events.
  const BOTH = {
    HOMEASSISTANT_URL: "ws://127.0.0.1:9",
    HOMEASSISTANT_TOKEN: "ha-test-token-0123456789abcdef",
    HOMEASSISTANT_ALLOWED_ENTITIES: "sensor.temp",
    TELEGRAM_BOT_TOKEN: "123456789:AAExampleTokenValueForTestsOnly_0123456789",
    TELEGRAM_ALLOWED_USER_IDS: "4242",
    TELEGRAM_ALLOWED_CHAT_IDS: "4242",
  };

  it("declares the external event types of BOTH integrations to the one dispatcher", () => {
    const types = EXTERNAL_EVENT_DEFINITIONS.map((definition) => definition.type);

    expect(types).toContain("homeassistant.state_changed");
    expect(types).toContain("telegram.update");
    expect(new Set(types).size).toBe(types.length);
  });

  it("starts, lists both integrations and closes cleanly", async () => {
    // main.ts always passes the tool registry: without it there is no integrations stack at all.
    const { baseUrl, server } = await start({
      withModel: true,
      env: BOTH,
      toolRegistry: createNativeToolRegistry("production"),
    });

    const response = await fetch(`${baseUrl}/api/v1/integrations`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: { id: string; kind: string }[] };
    const kinds = body.items.map((item) => item.kind);
    expect(kinds).toContain("home_assistant");
    expect(kinds).toContain("telegram");

    await expect(server.close()).resolves.toBeUndefined();
    servers.pop();
  });
});
