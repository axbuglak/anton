import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chatCompletionResponseSchema } from "../wire-schema.js";

const FIXTURE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const SONNET_MODEL_ID = "claude-sonnet-5-5";

interface Fixture {
  request: { method: string; path: string; body?: Record<string, unknown> };
  response: {
    status: number;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
    bodyFile?: string;
  };
}

function readText(fileName: string): string {
  return readFileSync(join(FIXTURE_DIRECTORY, fileName), "utf8");
}

function readFixture(name: string): Fixture {
  return JSON.parse(readText(`${name}.json`)) as Fixture;
}

const fixtureFiles = readdirSync(FIXTURE_DIRECTORY).filter(
  (name) => name.endsWith(".json") || name.endsWith(".sse"),
);

// What must never reach a committed file: credentials, account data, probe redaction markers.
const FORBIDDEN_CONTENT: ReadonlyArray<readonly [string, RegExp]> = [
  ["a redaction marker", /\[REDACTED/],
  ["a bearer token", /Bearer\s+\S/],
  ["an API key", /\bsk-[A-Za-z0-9]{8,}/],
  ["the key's account spend", /key-spend/i],
  ["a gateway call ID", /call-id/i],
  ["an email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
];

describe("IBM gateway fixtures are safe to commit", () => {
  it("has the fixtures the adapter tests need", () => {
    expect(fixtureFiles.length).toBeGreaterThanOrEqual(19);
  });

  it.each(fixtureFiles)("%s holds no credential or account data", (fileName) => {
    const content = readText(fileName);

    for (const [description, pattern] of FORBIDDEN_CONTENT) {
      expect(content, `${fileName} contains ${description}`).not.toMatch(pattern);
    }
  });

  it("lists only the one model the adapter needs, not the account's model list", () => {
    const models = readFixture("models").response.body as { data: Array<{ id: string }> };

    expect(models.data.map((model) => model.id)).toEqual([SONNET_MODEL_ID]);
  });

  it("never carries request headers, so no credential can be stored with a request", () => {
    for (const fileName of fixtureFiles.filter((name) => name.endsWith(".json"))) {
      expect(readFixture(fileName.replace(".json", "")).request).not.toHaveProperty("headers");
    }
  });
});

describe("IBM gateway fixtures describe the verified wire format", () => {
  it("returns an OpenAI-style completion with usage including cache fields", () => {
    const body = readFixture("openai-text").response.body as {
      choices: Array<{ finish_reason: string; message: { content: string } }>;
      usage: Record<string, number>;
    };

    expect(body.choices[0]?.message.content).toBe("pong");
    expect(body.choices[0]?.finish_reason).toBe("stop");
    expect(body.usage).toMatchObject({ prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 });
    expect(body.usage).toHaveProperty("cache_read_input_tokens");
  });

  it("returns OpenAI-style tool calls with JSON-string arguments and distinct IDs", () => {
    const body = readFixture("openai-parallel-tools").response.body as {
      choices: Array<{
        finish_reason: string;
        message: {
          tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    const calls = body.choices[0]?.message.tool_calls ?? [];

    expect(body.choices[0]?.finish_reason).toBe("tool_calls");
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((call) => call.id)).size).toBe(2);
    expect(JSON.parse(calls[1]?.function.arguments ?? "")).toEqual({ city: "Tokyo" });
  });

  it.each(["openai-tool-call", "openai-parallel-tools"])(
    "%s parses with the wire response schema, empty content and extra index key included",
    (name) => {
      const body = readFixture(name).response.body;
      const parsed = chatCompletionResponseSchema.parse(body);
      const rawMessage = (body as { choices: Array<{ message: { tool_calls: object[] } }> })
        .choices[0]?.message;

      expect(parsed.choices[0]?.message.content).toBe("");
      expect(rawMessage?.tool_calls.length).toBeGreaterThan(0);
      for (const rawCall of rawMessage?.tool_calls ?? []) {
        expect(rawCall).toHaveProperty("index");
      }
      expect(parsed.choices[0]?.message.tool_calls).toHaveLength(
        rawMessage?.tool_calls.length ?? -1,
      );
    },
  );

  it("answers a tool result with a tool message that refers back to the call ID", () => {
    const fixture = readFixture("openai-tool-result");
    const messages = fixture.request.body?.messages as Array<{
      role: string;
      tool_call_id?: string;
    }>;
    const call = (messages[1] as unknown as { tool_calls: Array<{ id: string }> }).tool_calls[0];

    expect(messages[2]).toMatchObject({ role: "tool", tool_call_id: call?.id });
  });

  it("streams OpenAI-style chunks that end with [DONE] and carry no usage", () => {
    const stream = readText("openai-stream.sse");

    expect(stream.trimEnd().endsWith("data: [DONE]")).toBe(true);
    expect(stream).not.toMatch(/"usage"/);
    expect(stream).toContain('"finish_reason":"stop"');
  });

  it("streams Anthropic-style events in the documented order with usage", () => {
    const events = [...readText("anthropic-stream.sse").matchAll(/^event: (\S+)$/gm)].map(
      (match) => match[1],
    );

    expect(events).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
  });

  it("rejects a forced tool choice on the Anthropic-style path with a 400", () => {
    const fixture = readFixture("anthropic-structured-output-rejected");

    expect(fixture.response.status).toBe(400);
    expect(JSON.stringify(fixture.response.body)).toContain("tool_choice");
  });

  it("returns 401 for a bad key and 403 for a model the key cannot use", () => {
    expect(readFixture("error-invalid-key").response.status).toBe(401);
    expect(readFixture("error-unknown-model").response.status).toBe(403);
    expect(readFixture("error-unknown-model").response.body).toMatchObject({
      error: { type: "team_model_access_denied" },
    });
  });

  it("returns a structured answer as JSON text in the message content", () => {
    const body = readFixture("openai-structured-output").response.body as {
      choices: Array<{ message: { content: string } }>;
    };

    expect(JSON.parse(body.choices[0]?.message.content ?? "")).toEqual({
      city: "Paris",
      country: "France",
    });
  });
});
