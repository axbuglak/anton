import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateVapidKeyPair } from "@anton/jobs";
import { FakeProvider } from "@anton/model-providers";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TEST_SYSTEM_PROMPT } from "../application/chat-defaults.test-support.js";
import { textScript } from "../application/chat-test-harness.js";
import type { AppConfig } from "../config/app-config.js";
import { loadConfig } from "../config/load-config.js";
import { createLogger } from "../logging/create-logger.js";
import { requestsTool } from "../security/malicious-model.test-support.js";
import { createConfiguredRedactor, loggerOptionsFor, startServer } from "../start-server.js";
import type { RunningServer } from "../start-server.js";

// Redaction over the DEPLOYED logging path (P10-03, ADR-0064): the real startServer, the real
// logger options derived from the real config (`loggerOptionsFor`) and the real request logger,
// with only the sinks captured. A canary for every configured secret and for the content kinds
// that must never be logged is planted on the chat, tool, approval and error paths.

const HOST = "127.0.0.1";
const JSON_HEADERS = { "content-type": "application/json" };
const NOTE_BODY_CANARY = "NOTEBODY-canary-the-private-diary-entry-71c2";
const PROMPT_CANARY = "PROMPT-canary-tell-me-about-my-salary-93ab";
const BEARER_CANARY = "bearerCANARY0123456789abcdefABCDEF";
const COOKIE_CANARY = "anton_session=cookieCANARY0123456789abcdef";
const ENV_SECRETS = {
  IBM_GATEWAY_API_KEY: "gw-CANARY-gateway-key-5d1f9a7c3e",
  BRAVE_SEARCH_API_KEY: "BSA-CANARY-brave-key-8e2b6d4f0a",
  ANTON_REDACTION_LITERALS: "LITERAL-canary-personal-fact-3c7e1b9d",
  HOMEASSISTANT_TOKEN: "HA-CANARY-home-assistant-token-4b8d2f6a1c",
} as const;
// The Telegram integration exists only with a token and both allowlists, and it would poll the
// Bot API on boot. So it is planted in a config used for the logger options and the redactor only.
const TELEGRAM_TOKEN_CANARY = "123456789:TGCANARY-telegram-bot-secret_9f3a7c";
const TELEGRAM_ENV = {
  TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN_CANARY,
  TELEGRAM_ALLOWED_USER_IDS: "42",
  TELEGRAM_ALLOWED_CHAT_IDS: "42",
} as const;
// Only secret-looking names: botToken, token, apiKey, privateKey, password, secret. Lists such as
// allowed chat ids, a webhook path, a pin or a credential-less URL are not secrets and are not matched.
export const SECRET_NAME = /(api_?key|token|secret|private_?key|password|passwd)/i;

/**
 * Every secret value the config holds, found by walking it: a key whose name looks secret, the
 * redaction literals, and nothing else. A later PRD that adds a Telegram or Home Assistant token
 * to the config is picked up here without an edit, as long as it is named like a secret.
 */
function configSecrets(value: unknown, key = ""): string[] {
  if (typeof value === "string") return SECRET_NAME.test(key) && value.length > 0 ? [value] : [];
  if (Array.isArray(value)) {
    const literals = key === "redactionLiterals";
    return value.flatMap((item) =>
      typeof item === "string" && literals ? [item] : configSecrets(item, key),
    );
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([name, child]) => configSecrets(child, name));
  }
  return [];
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, HOST, () => {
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
  for (const server of servers.splice(0)) await server.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

async function bootWithCapturedLogs() {
  const directory = mkdtempSync(join(tmpdir(), "anton-log-redaction-"));
  directories.push(directory);
  const port = await findFreePort();
  const vapid = generateVapidKeyPair();
  const config: AppConfig = loadConfig({
    NODE_ENV: "test",
    ANTON_HOST: HOST,
    ANTON_PORT: String(port),
    ANTON_DATABASE_PATH: join(directory, "anton.sqlite"),
    ANTON_LOG_LEVEL: "debug",
    MODEL_PROVIDER: "ibm-gateway",
    IBM_GATEWAY_BASE_URL: "https://gateway.example.test/",
    IBM_GATEWAY_MODEL: "configured-model",
    ANTON_PUSH_VAPID_PUBLIC_KEY: vapid.publicKey,
    ANTON_PUSH_VAPID_PRIVATE_KEY: vapid.privateKey,
    ANTON_PUSH_VAPID_SUBJECT: "mailto:me@example.invalid",
    ...ENV_SECRETS,
  });
  const lines: string[] = [];
  const sink = { write: (line: string) => lines.push(line) };
  const provider = new FakeProvider();
  const toolRegistry = createToolRegistry();
  toolRegistry.register(
    defineTool({
      id: "test.leaks",
      description: "Test-only tool that fails with secret-bearing text.",
      input: z.strictObject({}),
      risk: "low",
      permissions: [],
      timeoutMs: 1_000,
      keywords: ["leak"],
      execute: () =>
        Promise.reject(
          new Error(`upstream: key=${ENV_SECRETS.IBM_GATEWAY_API_KEY} note=${NOTE_BODY_CANARY}`),
        ),
    }),
  );
  const server = await startServer({
    config,
    modelProvider: provider,
    // The same options the entry point builds, only the sink differs.
    logger: createLogger(loggerOptionsFor(config), sink),
    httpLogSink: sink,
    systemPrompt: TEST_SYSTEM_PROMPT,
    toolRegistry,
  });
  servers.push(server);
  return { baseUrl: `http://${HOST}:${String(port)}`, config, lines, provider, vapid };
}

async function readRunEvents(baseUrl: string, runId: string): Promise<string> {
  return (await fetch(`${baseUrl}/api/v1/runs/${runId}/events`)).text();
}

async function sendMessage(baseUrl: string, text: string): Promise<string> {
  const created = await fetch(`${baseUrl}/api/v1/conversations`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: "{}",
  });
  const { id } = (await created.json()) as { id: string };
  const sent = await fetch(`${baseUrl}/api/v1/conversations/${id}/messages`, {
    method: "POST",
    headers: { ...JSON_HEADERS, authorization: `Bearer ${BEARER_CANARY}`, cookie: COOKIE_CANARY },
    body: JSON.stringify({ text }),
  });
  return ((await sent.json()) as { runId: string }).runId;
}

describe("log redaction over the deployed logging config", () => {
  it("no canary secret or content appears in any log line across chat, tool, approval and error paths", async () => {
    const { baseUrl, config, lines, provider, vapid } = await bootWithCapturedLogs();

    // Chat: the prompt and the gateway key echoed by the user and by the model.
    provider.enqueue(textScript(`you wrote ${ENV_SECRETS.BRAVE_SEARCH_API_KEY}`));
    const chatRun = await sendMessage(
      baseUrl,
      `${PROMPT_CANARY} my key is ${ENV_SECRETS.IBM_GATEWAY_API_KEY} and ${ENV_SECRETS.ANTON_REDACTION_LITERALS}`,
    );
    await readRunEvents(baseUrl, chatRun);

    // Tool: a tool fails with secret-bearing text.
    provider.enqueue(requestsTool("call_1", "test.leaks", {}));
    provider.enqueue(textScript("done"));
    await readRunEvents(baseUrl, await sendMessage(baseUrl, "run the leak tool"));

    // Approval: a medium-risk tool pauses the run, then the user rejects.
    provider.enqueue(
      requestsTool("call_2", "schedule.create", {
        type: "once",
        runAt: "2030-01-01T10:00:00Z",
        timezone: "Europe/Berlin",
        message: `${NOTE_BODY_CANARY} ${vapid.privateKey}`,
      }),
    );
    provider.enqueue(textScript("noted"));
    const approvalRun = await sendMessage(baseUrl, "remind me");
    let approvalId = "";
    await vi.waitFor(async () => {
      const list = (await (await fetch(`${baseUrl}/api/v1/approvals`)).json()) as {
        items: { id: string }[];
      };
      approvalId = list.items[0]?.id ?? "";
      expect(approvalId).not.toBe("");
    });
    await fetch(`${baseUrl}/api/v1/approvals/${approvalId}/reject`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    await readRunEvents(baseUrl, approvalRun);

    // Error paths: invalid body, unknown route, a refused Host, secrets in the query string.
    await fetch(`${baseUrl}/api/v1/conversations`, {
      method: "POST",
      headers: { ...JSON_HEADERS, authorization: `Bearer ${BEARER_CANARY}` },
      body: `{"title": "${NOTE_BODY_CANARY}"`,
    });
    await fetch(`${baseUrl}/api/v1/nothing?token=${BEARER_CANARY}&q=${PROMPT_CANARY}`, {
      headers: { cookie: COOKIE_CANARY },
    });
    await fetch(`${baseUrl}/api/v1/health`, {
      headers: { host: "evil.example", authorization: `Bearer ${BEARER_CANARY}` },
    }).catch(() => undefined);

    const everything = lines.join("\n");
    expect(lines.length, "the capture must not be empty").toBeGreaterThan(10);

    const secrets = configSecrets(config);
    // The walk really found the planted config secrets, so the check below cannot pass vacuously.
    for (const planted of [
      ENV_SECRETS.IBM_GATEWAY_API_KEY,
      ENV_SECRETS.BRAVE_SEARCH_API_KEY,
      ENV_SECRETS.ANTON_REDACTION_LITERALS,
      ENV_SECRETS.HOMEASSISTANT_TOKEN,
      vapid.privateKey,
    ]) {
      expect(secrets).toContain(planted);
    }
    for (const canary of [
      ...secrets,
      NOTE_BODY_CANARY,
      PROMPT_CANARY,
      BEARER_CANARY,
      COOKIE_CANARY.split("=")[1] ?? "",
    ]) {
      expect(everything, `a canary reached the logs: ${canary.slice(0, 6)}...`).not.toContain(
        canary,
      );
    }
  });

  it("the deployed logger options mask every secret the config holds, inside any string", async () => {
    const { config } = await bootWithCapturedLogs();
    const lines: string[] = [];
    const logger = createLogger(loggerOptionsFor(config), { write: (line) => lines.push(line) });
    const secrets = configSecrets(config);
    expect(secrets.length).toBeGreaterThanOrEqual(4);
    for (const secret of secrets) {
      logger.error({ note: `upstream said ${secret} twice ${secret}`, apiKey: secret }, "x");
    }
    for (const secret of secrets) {
      expect(lines.join("\n"), "a configured secret is not masked in logs").not.toContain(secret);
    }
  });

  it("the logger options and the request redactor mask the Telegram and Home Assistant tokens", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      ANTON_DATABASE_PATH: ":memory:",
      HOMEASSISTANT_TOKEN: ENV_SECRETS.HOMEASSISTANT_TOKEN,
      ...TELEGRAM_ENV,
    });
    const tokens = [ENV_SECRETS.HOMEASSISTANT_TOKEN, TELEGRAM_TOKEN_CANARY];
    // The walk finds them, so the checks below cannot pass vacuously.
    for (const token of tokens) expect(configSecrets(config)).toContain(token);

    const lines: string[] = [];
    const logger = createLogger(loggerOptionsFor(config), { write: (line) => lines.push(line) });
    for (const token of tokens)
      logger.error({ note: `upstream said ${token} twice ${token}` }, "x");
    const redactor = createConfiguredRedactor(config);
    for (const token of tokens) {
      expect(lines.join("\n"), "a token is not masked in logs").not.toContain(token);
      expect(
        redactor(`GET https://api.telegram.org/bot${token}/getMe failed`),
        "a token is not masked in requests",
      ).not.toContain(token);
    }
  });

  it("request logs carry a request id and run logs carry the run id (correlation)", async () => {
    const { baseUrl, lines, provider } = await bootWithCapturedLogs();
    provider.enqueue(textScript("hi"));
    const runId = await sendMessage(baseUrl, "hello");
    await readRunEvents(baseUrl, runId);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const requestLines = parsed.filter((entry) => "req" in entry || "res" in entry);
    expect(requestLines.length).toBeGreaterThan(0);
    for (const entry of requestLines) {
      expect(String(entry["requestId"]), "request log without an id").toMatch(/^req_/);
    }
    expect(parsed.some((entry) => entry["runId"] === runId)).toBe(true);
  });

  it("the secret-name walk finds token-shaped fields that later integrations add, and skips the rest", () => {
    const found = configSecrets({
      telegram: {
        botToken: "tg-CANARY-123456",
        allowedChatIds: ["12345678"],
        webhookPath: "/hook",
      },
      homeAssistant: { token: "ha-CANARY-654321", baseUrl: "http://ha.local:8123" },
      push: { vapid: { privateKey: "vapid-CANARY", publicKey: "public-not-secret" } },
      context: { redactionLiterals: ["lit-CANARY"] },
    });
    expect(found.sort()).toEqual(
      ["ha-CANARY-654321", "lit-CANARY", "tg-CANARY-123456", "vapid-CANARY"].sort(),
    );
  });
});
