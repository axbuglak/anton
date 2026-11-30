import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runProbe } from "./run-probe.mjs";

// A made-up key. The mock gateway echoes whatever it receives, like a careless real one.
const FAKE_KEY = "sk-live-9f8e7d6c5b4a39281706-ZZTOP-not-a-real-key";
const SONNET = "claude-sonnet-test";
const TIMEOUT_MS = 5000;

function readJson(request) {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      resolve(body === "" ? {} : JSON.parse(body));
    });
  });
}

function reply(response, status, body, contentType = "application/json") {
  response.writeHead(status, { "content-type": contentType });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

function completion(message, finishReason = "stop") {
  return {
    choices: [{ finish_reason: finishReason, message: { role: "assistant", ...message } }],
    usage: { prompt_tokens: 5, completion_tokens: 3 },
  };
}

function toolCall(id, city) {
  return {
    id,
    type: "function",
    function: { name: "get_current_time", arguments: JSON.stringify({ city }) },
  };
}

/** A gateway that speaks the OpenAI style only and leaks the key it was sent in its errors. */
async function handleOpenAiStyle(request, response, { listsModels }) {
  const { url, method, headers } = request;
  const authorization = headers.authorization ?? "";

  if (method === "GET" && url === "/v1/models" && listsModels) {
    return reply(response, 200, { data: [{ id: "gpt-other" }, { id: SONNET }] });
  }
  if (method !== "POST" || url !== "/v1/chat/completions") {
    return reply(response, 404, { error: "not found" });
  }
  if (authorization !== `Bearer ${FAKE_KEY}`) {
    return reply(response, 401, { error: `bad credential ${authorization}` });
  }

  const body = await readJson(request);
  if (body.model !== SONNET) {
    return reply(response, 400, { error: `unknown model for ${authorization}` });
  }
  if (body.stream) {
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "po" } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ng" } }], usage: { prompt_tokens: 5 } })}`,
      "data: [DONE]",
    ];
    return reply(response, 200, `${chunks.join("\n\n")}\n\n`, "text/event-stream");
  }
  if (body.response_format) {
    return reply(response, 200, completion({ content: '{"city":"Paris","country":"France"}' }));
  }
  if (JSON.stringify(body.messages).includes("image_url")) {
    return reply(response, 200, completion({ content: "Red" }));
  }
  if (body.tools) {
    const sawToolResult = body.messages.some((message) => message.role === "tool");
    if (sawToolResult) {
      return reply(response, 200, completion({ content: "It is noon in Berlin." }));
    }
    const wantsTwo = JSON.stringify(body.messages).includes("Tokyo");
    const calls = wantsTwo
      ? [toolCall("call_1", "Berlin"), toolCall("call_2", "Tokyo")]
      : [toolCall("call_1", "Berlin")];
    return reply(response, 200, completion({ content: null, tool_calls: calls }, "tool_calls"));
  }
  return reply(response, 200, completion({ content: "pong" }));
}

function startGateway(options) {
  const server = createServer((request, response) => {
    handleOpenAiStyle(request, response, options).catch(() => {
      reply(response, 500, { error: "mock failure" });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, baseUrl: new URL(`http://127.0.0.1:${server.address().port}/`) });
    });
  });
}

function filesIn(directory) {
  return readdirSync(directory).map((name) => join(directory, name));
}

describe("runProbe against a mock gateway", () => {
  let gateway;
  let outputDirectory;

  beforeEach(() => {
    outputDirectory = mkdtempSync(join(tmpdir(), "probe-test-"));
  });

  afterEach(async () => {
    rmSync(outputDirectory, { recursive: true, force: true });
    await new Promise((resolve) => gateway?.server.close(resolve));
    gateway = undefined;
  });

  async function probe(overrides = {}, gatewayOptions = { listsModels: true }) {
    gateway = await startGateway(gatewayOptions);
    return runProbe({
      baseUrl: gateway.baseUrl,
      apiKey: FAKE_KEY,
      model: undefined,
      timeoutMs: TIMEOUT_MS,
      outputDirectory,
      ...overrides,
    });
  }

  it("finds the model and the protocol, then confirms each capability", async () => {
    const result = await probe();
    const findings = result.findings.join("\n");

    expect(findings).toContain(`Model ID ${SONNET} (found in the gateway's own model list)`);
    expect(findings).toContain("OpenAI-style answers at /v1/chat/completions");
    expect(findings).not.toContain("Anthropic Messages-style answers");
    expect(findings).toContain("streaming: server-sent events");
    expect(findings).toContain("ends with [DONE]");
    expect(findings).toContain("tool calling: round trip works, arguments parse as JSON");
    expect(findings).toContain("parallel tool calls: yes (2)");
    expect(findings).toContain("structured output: works");
    expect(findings).toContain("image input: works");
    expect(findings).toContain("invalid key: HTTP 401");
  });

  it("does not run the capability stages for a style that did not answer", async () => {
    const result = await probe();

    const anthropicStages = result.stages.filter((stage) => stage.name.startsWith("anthropic"));

    expect(anthropicStages.map((stage) => stage.name)).toEqual([
      "anthropic text",
      "anthropic text",
    ]);
    expect(anthropicStages.every((stage) => stage.status === 404)).toBe(true);
  });

  it("never writes the key to any file, even when the gateway echoes it back", async () => {
    const result = await probe();

    const files = filesIn(result.directory);
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content, file).not.toContain(FAKE_KEY);
      expect(content, file).not.toContain(Buffer.from(FAKE_KEY).toString("base64"));
    }
    // The echo really happened, so the check above is meaningful.
    const unknownModelBody = readFileSync(
      files.find((file) => file.endsWith("unknown-model.body.txt")),
      "utf8",
    );
    expect(unknownModelBody).toContain("unknown model for Bearer [REDACTED]");
  });

  it("keeps the output private to the user", async () => {
    const result = await probe();

    expect(statSync(result.directory).mode & 0o077).toBe(0);
    for (const file of filesIn(result.directory)) {
      expect(statSync(file).mode & 0o077, file).toBe(0);
    }
  });

  it("stops without guessing when no Sonnet model can be found", async () => {
    const result = await probe({}, { listsModels: false });

    expect(result.findings.join("\n")).toContain("No Sonnet model ID found");
    expect(result.stages.some((stage) => stage.name.endsWith(" text"))).toBe(false);
  });

  it("uses a model ID the user gives instead of discovering one", async () => {
    const result = await probe({ model: SONNET }, { listsModels: false });

    expect(result.findings.join("\n")).toContain(`Model ID ${SONNET} (given)`);
    expect(result.findings.join("\n")).toContain("OpenAI-style answers");
  });

  it("explains how to read the results when nothing answers", async () => {
    const result = await probe({ model: "gpt-other" });

    expect(result.findings.join("\n")).toContain("Neither protocol style answered");
  });

  it("records a network failure as a stage error and carries on", async () => {
    gateway = await startGateway({ listsModels: true });
    const send = () => Promise.resolve({ error: "ECONNREFUSED", latencyMs: 1 });

    const result = await runProbe({
      baseUrl: gateway.baseUrl,
      apiKey: FAKE_KEY,
      model: SONNET,
      timeoutMs: TIMEOUT_MS,
      outputDirectory,
      send,
    });

    expect(result.stages.every((stage) => stage.verdict === "failed")).toBe(true);
    expect(result.markdown).toContain("error: ECONNREFUSED");
    expect(result.findings.join("\n")).toContain("Neither protocol style answered");
  });
});
