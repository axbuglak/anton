import type { HttpClient } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import {
  EXIT_CANCELLED,
  EXIT_OK,
  EXIT_PROVIDER_FAILURE,
  EXIT_USAGE_OR_CONFIG,
  runProviderAsk,
} from "./run-provider-ask.js";

// The package root does not re-export the request type, so derive it from the client.
type HttpPostRequest = Parameters<HttpClient["post"]>[0];

const KEY_CANARY = "sk-canary-key-do-not-leak-4242";
const BASE_URL = "https://gateway-canary.test";
const MODEL = "claude-sonnet-5-5";
const FAKE_CLOCK_STEP_MS = 50;
const PROMPT = "Reply with one word";

const VALID_ENV = {
  MODEL_PROVIDER: "ibm-gateway",
  IBM_GATEWAY_BASE_URL: BASE_URL,
  IBM_GATEWAY_API_KEY: KEY_CANARY,
  IBM_GATEWAY_MODEL: MODEL,
  // A failure is reported once, not retried behind the test's back.
  IBM_GATEWAY_MAX_RETRIES: "0",
};

const encoder = new TextEncoder();

// --- fake HTTP ----------------------------------------------------------------------------------

function headerReader(headers: Record<string, string>): { get(name: string): string | null } {
  return { get: (name) => headers[name.toLowerCase()] ?? null };
}

function textBody(content: string): string {
  return JSON.stringify({
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    usage: { prompt_tokens: 20, completion_tokens: 4 },
  });
}

/** Answers every request with one fixed non-streaming reply. */
function postReturning(
  status: number,
  text: string,
  headers: Record<string, string> = {},
): HttpClient {
  return {
    post: () => Promise.resolve({ status, text, headers: headerReader(headers) }),
    openStream: () => Promise.reject(new Error("openStream is not used by generate")),
  };
}

const delta = (text: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`;
const finish = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;
const usageChunk = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\n`;
const DONE = "data: [DONE]\n\n";

/** Streams the given SSE text, then runs `afterParts` (to wait or fail) before the body ends. */
function openStreamReturning(
  parts: readonly string[],
  afterParts: (signal: AbortSignal) => Promise<void> = () => Promise.resolve(),
  status = 200,
): HttpClient {
  return {
    post: () => Promise.reject(new Error("post is not used by stream")),
    openStream: (request: HttpPostRequest) =>
      Promise.resolve({
        status,
        headers: headerReader({ "content-type": "text/event-stream" }),
        body: {
          async *[Symbol.asyncIterator]() {
            for (const part of parts) {
              yield encoder.encode(part);
            }
            await afterParts(request.signal);
          },
        },
      }),
  };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((_resolve, reject) => {
    const fail = (): void => {
      reject(signal.reason as Error);
    };
    // The abort may already have happened, like `fetch` rejecting at once on an aborted signal.
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
  });
}

// --- harness ------------------------------------------------------------------------------------

interface RunOptions {
  readonly argv?: readonly string[];
  readonly env?: Record<string, string | undefined>;
  readonly http?: HttpClient;
  readonly signal?: AbortSignal;
  readonly onStdout?: (text: string) => void;
  readonly stdoutIsTty?: boolean;
}

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(options: RunOptions = {}): Promise<RunResult> {
  let stdout = "";
  let stderr = "";
  let tick = 0;
  const exitCode = await runProviderAsk({
    argv: options.argv ?? [PROMPT],
    env: options.env ?? VALID_ENV,
    io: {
      stdoutIsTty: options.stdoutIsTty ?? false,
      stdout: {
        write: (text) => {
          stdout += text;
          options.onStdout?.(text);
        },
      },
      stderr: {
        write: (text) => {
          stderr += text;
        },
      },
    },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    dependencies: {
      ...(options.http === undefined ? {} : { http: options.http }),
      now: () => (tick += FAKE_CLOCK_STEP_MS) - FAKE_CLOCK_STEP_MS,
    },
  });
  return { exitCode, stdout, stderr };
}

function expectNothingSecret(result: RunResult): void {
  const everything = result.stdout + result.stderr;
  expect(everything).not.toContain(KEY_CANARY);
  expect(everything).not.toContain("gateway-canary");
}

// --- generate -----------------------------------------------------------------------------------

describe("runProviderAsk: generate", () => {
  it("prints exactly the answer to stdout and the summary to stderr", async () => {
    const http = postReturning(200, textBody("pong"), {
      "x-litellm-response-cost": "7.999999999999999e-05",
    });

    const result = await run({ http });

    expect(result.exitCode).toBe(EXIT_OK);
    expect(result.stdout).toBe("pong\n");
    expect(result.stderr).toContain("provider: ibm-gateway");
    expect(result.stderr).toContain(`model: ${MODEL}`);
    expect(result.stderr).toContain("finish reason: stop");
    expect(result.stderr).toContain(`latency: ${String(FAKE_CLOCK_STEP_MS)} ms`);
    expect(result.stderr).toContain("input tokens: 20");
    expect(result.stderr).toContain("output tokens: 4");
    expect(result.stderr).toContain("cost: $0.000080");
    expectNothingSecret(result);
  });

  it("sends the prompt as the one user message with the requested token limit", async () => {
    const requests: HttpPostRequest[] = [];
    const http: HttpClient = {
      openStream: () => Promise.reject(new Error("unused")),
      post: (request) => {
        requests.push(request);
        return Promise.resolve({ status: 200, text: textBody("ok"), headers: headerReader({}) });
      },
    };

    await run({ http, argv: [PROMPT, "--max-output-tokens", "99"] });

    const body = JSON.parse(requests[0]?.body ?? "{}") as Record<string, unknown>;
    expect(body).toMatchObject({
      model: MODEL,
      max_tokens: 99,
      messages: [{ role: "user", content: PROMPT }],
    });
    expect(body).not.toHaveProperty("tools");
  });

  it("does not print a cost when the gateway sent none", async () => {
    const result = await run({ http: postReturning(200, textBody("pong")) });

    expect(result.stderr).not.toContain("cost:");
  });
});

describe("runProviderAsk: no retries", () => {
  it("sends exactly one request for a 503 even when retries are configured", async () => {
    let requests = 0;
    const http: HttpClient = {
      openStream: () => Promise.reject(new Error("unused")),
      post: () => {
        requests += 1;
        return Promise.resolve({ status: 503, text: "{}", headers: headerReader({}) });
      },
    };

    const result = await run({ http, env: { ...VALID_ENV, IBM_GATEWAY_MAX_RETRIES: "3" } });

    expect(result.exitCode).toBe(EXIT_PROVIDER_FAILURE);
    expect(requests).toBe(1);
  });
});

describe("runProviderAsk: terminal safety", () => {
  const ESC = String.fromCharCode(0x1b);
  const hostileDeltas = [delta(`a${ESC}]0;owned`), delta(`\u0007b${ESC}`), delta("[31mc\td\n")];

  it("strips control characters from model text on a terminal, keeping newline and tab", async () => {
    const http = openStreamReturning([...hostileDeltas, finish, DONE]);

    const result = await run({ http, argv: [PROMPT, "--stream"], stdoutIsTty: true });

    expect(result.stdout).toBe("a]0;ownedb[31mc\td\n\n");
    expect(result.stdout).not.toContain(ESC);
  });

  it("leaves piped output untouched", async () => {
    const http = openStreamReturning([...hostileDeltas, finish, DONE]);

    const result = await run({ http, argv: [PROMPT, "--stream"], stdoutIsTty: false });

    expect(result.stdout).toContain(ESC);
  });

  it("strips the answer of a non-streaming call on a terminal", async () => {
    const http = postReturning(200, textBody(`x${ESC}[2Jy`));

    const result = await run({ http, stdoutIsTty: true });

    expect(result.stdout).toBe("x[2Jy\n");
  });
});

// --- stream -------------------------------------------------------------------------------------

describe("runProviderAsk: --stream", () => {
  it("prints each delta to stdout and ends with a summary on stderr", async () => {
    const http = openStreamReturning([delta("Hel"), delta("lo"), usageChunk, finish, DONE]);

    const result = await run({ http, argv: [PROMPT, "--stream"] });

    expect(result.exitCode).toBe(EXIT_OK);
    expect(result.stdout).toBe("Hello\n");
    expect(result.stderr).toContain("finish reason: stop");
    expect(result.stderr).toContain("time to first delta: 50 ms");
    expect(result.stderr).toContain("input tokens: 9");
    expect(result.stderr).toContain("output tokens: 3");
    expect(result.stderr).not.toContain("not reported");
    expectNothingSecret(result);
  });

  it("writes the first delta before the stream has ended", async () => {
    const seenBeforeEnd: string[] = [];
    let written = "";
    const http = openStreamReturning([delta("early")], () => {
      seenBeforeEnd.push(written);
      return Promise.resolve();
    });

    await run({
      http,
      argv: [PROMPT, "--stream"],
      onStdout: (text) => {
        written += text;
      },
    });

    expect(seenBeforeEnd).toEqual(["early"]);
  });

  it("notes that usage is not reported when the stream had no usage event", async () => {
    const http = openStreamReturning([delta("pong"), finish, DONE]);

    const result = await run({ http, argv: [PROMPT, "--stream"] });

    expect(result.exitCode).toBe(EXIT_OK);
    expect(result.stdout).toBe("pong\n");
    expect(result.stderr).toContain("usage: not reported on streams");
  });

  it("exits 1 with the error kind when the stream fails", async () => {
    const http = openStreamReturning([delta("par")], () => Promise.reject(new Error("socket")));

    const result = await run({ http, argv: [PROMPT, "--stream"] });

    expect(result.exitCode).toBe(EXIT_PROVIDER_FAILURE);
    expect(result.stderr).toContain("error: ");
    expect(result.stderr).toContain("retryable=");
    expectNothingSecret(result);
  });

  it("exits 1 when the gateway rejects the stream request", async () => {
    const http = openStreamReturning([], undefined, 401);

    const result = await run({ http, argv: [PROMPT, "--stream"] });

    expect(result.exitCode).toBe(EXIT_PROVIDER_FAILURE);
    expect(result.stderr).toContain("error: auth retryable=no");
  });

  it("exits 130 and reports cancelled when aborted mid-stream", async () => {
    const controller = new AbortController();
    const http = openStreamReturning([delta("first")], waitForAbort);

    const result = await run({
      http,
      signal: controller.signal,
      argv: [PROMPT, "--stream"],
      onStdout: () => {
        controller.abort();
      },
    });

    expect(result.exitCode).toBe(EXIT_CANCELLED);
    expect(result.stdout).toBe("first");
    expect(result.stderr).toContain("cancelled");
  });
});

// --- provider failures --------------------------------------------------------------------------

describe("runProviderAsk: provider errors", () => {
  const cases = [
    { name: "auth", status: 401, headers: {}, expected: "error: auth retryable=no" },
    {
      name: "rate-limit",
      status: 429,
      headers: { "retry-after": "7" },
      expected: "error: rate-limit retryable=yes",
    },
    { name: "unavailable", status: 503, headers: {}, expected: "error: unavailable retryable=yes" },
    { name: "timeout", status: 408, headers: {}, expected: "error: timeout retryable=yes" },
    {
      name: "invalid-request",
      status: 400,
      headers: {},
      expected: "error: invalid-request retryable=no",
    },
  ];

  it.each(cases)(
    "reports $name with exit 1 and no body content",
    async ({ status, headers, expected }) => {
      const body = JSON.stringify({ error: { message: `bad key ${KEY_CANARY} at ${BASE_URL}` } });

      const result = await run({ http: postReturning(status, body, headers) });

      expect(result.exitCode).toBe(EXIT_PROVIDER_FAILURE);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(expected);
      expect(result.stderr).not.toContain("bad key");
      expectNothingSecret(result);
    },
  );

  it("prints the retry-after hint for a rate limit", async () => {
    const result = await run({ http: postReturning(429, "{}", { "retry-after": "7" }) });

    expect(result.stderr).toContain("retry after: 7000 ms");
  });

  it("reports a malformed response when the body is not valid", async () => {
    const result = await run({ http: postReturning(200, `not json ${KEY_CANARY}`) });

    expect(result.exitCode).toBe(EXIT_PROVIDER_FAILURE);
    expect(result.stderr).toContain("error: malformed-response retryable=no");
    expectNothingSecret(result);
  });

  it("prints only the class name for an error that is not a provider error", async () => {
    const http: HttpClient = {
      openStream: () => Promise.reject(new Error("unused")),
      post: () => {
        throw new RangeError(`explodes with ${KEY_CANARY}`);
      },
    };

    const result = await run({ http });

    expect(result.exitCode).toBe(EXIT_PROVIDER_FAILURE);
    expectNothingSecret(result);
  });

  it("exits 130 when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await run({
      http: postReturning(200, textBody("late")),
      signal: controller.signal,
    });

    expect(result.exitCode).toBe(EXIT_CANCELLED);
    expect(result.stderr).toContain("cancelled");
    expect(result.stdout).toBe("");
  });
});

// --- arguments and config -----------------------------------------------------------------------

describe("runProviderAsk: bad input", () => {
  const unusedHttp = postReturning(200, textBody("never asked"));

  it.each([
    { name: "a missing prompt", argv: [] },
    { name: "an empty prompt", argv: ["   "] },
    { name: "a non-numeric token limit", argv: [PROMPT, "--max-output-tokens", "many"] },
    { name: "a zero token limit", argv: [PROMPT, "--max-output-tokens", "0"] },
    { name: "a token limit above the maximum", argv: [PROMPT, "--max-output-tokens", "4097"] },
    { name: "an unknown flag", argv: [PROMPT, "--verbose"] },
    { name: "two prompts", argv: ["one", "two"] },
  ])("exits 2 for $name", async ({ argv }) => {
    const result = await run({ argv, http: unusedHttp });

    expect(result.exitCode).toBe(EXIT_USAGE_OR_CONFIG);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("error: ");
    expect(result.stderr).toContain("Usage:");
  });

  it("prints usage to stdout and exits 0 for --help", async () => {
    const result = await run({ argv: ["--help"], env: {} });

    expect(result.exitCode).toBe(EXIT_OK);
    expect(result.stdout).toContain("Usage:");
  });

  it("names only the variable for an invalid config value", async () => {
    const env = { ...VALID_ENV, IBM_GATEWAY_API_KEY: "has a space in it" };

    const result = await run({ env });

    expect(result.exitCode).toBe(EXIT_USAGE_OR_CONFIG);
    expect(result.stderr).toContain("IBM_GATEWAY_API_KEY");
    expect(result.stderr).not.toContain("has a space in it");
  });

  it("names the missing variables when the gateway settings are incomplete", async () => {
    const result = await run({ env: { MODEL_PROVIDER: "ibm-gateway" } });

    expect(result.exitCode).toBe(EXIT_USAGE_OR_CONFIG);
    expect(result.stderr).toContain("IBM_GATEWAY_BASE_URL");
    expect(result.stderr).toContain("IBM_GATEWAY_API_KEY");
    expect(result.stderr).toContain("IBM_GATEWAY_MODEL");
  });

  it("exits 2 with a hint when MODEL_PROVIDER is not set", async () => {
    const result = await run({ env: {} });

    expect(result.exitCode).toBe(EXIT_USAGE_OR_CONFIG);
    expect(result.stderr).toContain("MODEL_PROVIDER");
    expect(result.stdout).toBe("");
  });
});
