import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, NetworkError, ReplayGapError, UnexpectedResponseError } from "../errors.js";
import { streamRunEvents as readRunEvents } from "../sse/index.js";
import type { FetchLike, StreamOptions } from "../types.js";
import { InvalidArgumentError, createApiClient } from "./index.js";
import { MAX_RESPONSE_BODY_BYTES } from "./read-json-body.js";

vi.mock("../sse/index.js", () => ({ streamRunEvents: vi.fn() }));

const CONVERSATION_ID = "conv_01ABC";
const RUN_ID = "run_01ABC";
const SERVER_TEXT = "secret server text";

const conversation = {
  id: CONVERSATION_ID,
  title: "Hello",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  activeRunId: null,
  retrievalEnabled: null,
};
const message = {
  id: "msg_01ABC",
  conversationId: CONVERSATION_ID,
  sequence: 1,
  role: "user",
  status: "complete",
  text: "hi",
  toolCalls: [],
  toolResult: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorEnvelope(code: string, extra: object = {}): unknown {
  return { error: { code, message: SERVER_TEXT, requestId: "req_1", ...extra } };
}

interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit;
}

function requestUrl(input: Parameters<FetchLike>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

/** A fetch that never answers and rejects when its signal aborts, like the real one. */
const hangingFetch: FetchLike = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new Error("aborted", { cause: init.signal?.reason }));
    });
  });

function stubFetch(respond: () => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = (input, init) => {
    calls.push({ url: requestUrl(input), init: init ?? {} });
    return Promise.resolve(respond());
  };
  return { fetch, calls };
}

function lastCall(calls: readonly RecordedCall[]): RecordedCall {
  const call = calls.at(-1);
  if (call === undefined) {
    throw new Error("fetch was not called");
  }
  return call;
}

function headersOf(call: RecordedCall): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

/** A timer the test fires by hand, so deadlines never depend on wall-clock time. */
function createManualTimers() {
  const pending = new Map<number, () => void>();
  let nextHandle = 1;
  return {
    setTimer: (callback: () => void) => {
      const handle = nextHandle++;
      pending.set(handle, callback);
      return handle;
    },
    clearTimer: (handle: unknown) => {
      pending.delete(handle as number);
    },
    fireAll: () => {
      for (const callback of [...pending.values()]) {
        callback();
      }
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(readRunEvents).mockReset();
});

describe("routes", () => {
  it("getHealth sends GET with Accept and no Content-Type", async () => {
    const { fetch, calls } = stubFetch(() =>
      jsonResponse({ status: "ok", version: "1", uptimeSeconds: 3 }),
    );

    const health = await createApiClient({ fetch }).getHealth();

    expect(health.status).toBe("ok");
    const call = lastCall(calls);
    expect(call.url).toBe("/api/v1/health");
    expect(call.init.method).toBe("GET");
    expect(headersOf(call)).toEqual({ Accept: "application/json" });
    expect(call.init.body).toBeUndefined();
    expect(call.init.credentials).toBe("same-origin");
  });

  it("listConversations sends limit and cursor as query parameters", async () => {
    const { fetch, calls } = stubFetch(() =>
      jsonResponse({ items: [conversation], nextCursor: "n" }),
    );

    const page = await createApiClient({ fetch }).listConversations({ limit: 20, cursor: "a b&c" });

    expect(page.nextCursor).toBe("n");
    expect(lastCall(calls).url).toBe("/api/v1/conversations?limit=20&cursor=a+b%26c");
  });

  it("listConversations omits the query string when no option is given", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ items: [], nextCursor: null }));

    await createApiClient({ fetch }).listConversations();

    expect(lastCall(calls).url).toBe("/api/v1/conversations");
  });

  it("createConversation sends POST with Content-Type and the title", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation, 201));

    await createApiClient({ fetch }).createConversation({ title: "Hello" });

    const call = lastCall(calls);
    expect(call.url).toBe("/api/v1/conversations");
    expect(call.init.method).toBe("POST");
    expect(headersOf(call)).toEqual({
      Accept: "application/json",
      "Content-Type": "application/json",
      // P5-06: writes carry the CSRF marker header, reads do not.
      "X-Anton-Client": "web",
    });
    expect(call.init.body).toBe('{"title":"Hello"}');
  });

  it("createConversation without input sends no body but still declares JSON", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation, 201));

    await createApiClient({ fetch }).createConversation();

    const call = lastCall(calls);
    expect(call.init.body).toBeUndefined();
    expect(headersOf(call)["Content-Type"]).toBe("application/json");
  });

  it("getConversation sends GET to the conversation path", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation));

    await createApiClient({ fetch }).getConversation(CONVERSATION_ID);

    expect(lastCall(calls).url).toBe(`/api/v1/conversations/${CONVERSATION_ID}`);
    expect(lastCall(calls).init.method).toBe("GET");
  });

  it("updateConversation sends PATCH with Content-Type and the patch", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation));

    await createApiClient({ fetch }).updateConversation(CONVERSATION_ID, { archived: true });

    const call = lastCall(calls);
    expect(call.url).toBe(`/api/v1/conversations/${CONVERSATION_ID}`);
    expect(call.init.method).toBe("PATCH");
    expect(headersOf(call)["Content-Type"]).toBe("application/json");
    expect(call.init.body).toBe('{"archived":true}');
  });

  it("listMessages sends GET with query parameters", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ items: [message], nextCursor: null }));

    const page = await createApiClient({ fetch }).listMessages(CONVERSATION_ID, { limit: 5 });

    expect(page.items).toHaveLength(1);
    expect(lastCall(calls).url).toBe(`/api/v1/conversations/${CONVERSATION_ID}/messages?limit=5`);
  });

  it("sendMessage sends POST with exactly { text } and returns the run id", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ runId: RUN_ID }, 202));

    const result = await createApiClient({ fetch }).sendMessage(CONVERSATION_ID, "hi there");

    expect(result).toEqual({ runId: RUN_ID });
    const call = lastCall(calls);
    expect(call.url).toBe(`/api/v1/conversations/${CONVERSATION_ID}/messages`);
    expect(call.init.method).toBe("POST");
    expect(headersOf(call)["Content-Type"]).toBe("application/json");
    expect(call.init.body).toBe('{"text":"hi there"}');
  });

  it("cancelRun sends POST with Content-Type and no body", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ outcome: "cancel_requested" }));

    const result = await createApiClient({ fetch }).cancelRun(RUN_ID);

    expect(result).toEqual({ outcome: "cancel_requested" });
    const call = lastCall(calls);
    expect(call.url).toBe(`/api/v1/runs/${RUN_ID}/cancel`);
    expect(call.init.method).toBe("POST");
    expect(call.init.body).toBeUndefined();
    expect(headersOf(call)["Content-Type"]).toBe("application/json");
  });

  it("searchMemory sends the query URL-encoded and parses the hits", async () => {
    const hit = {
      chunkId: "chk_1",
      path: "a.md",
      title: null,
      headingPath: "",
      snippet: "s",
      score: 1,
    };
    const { fetch, calls } = stubFetch(() => jsonResponse({ hits: [hit] }));

    const result = await createApiClient({ fetch }).searchMemory("a&b=c д", { limit: 5 });

    expect(result.hits).toEqual([hit]);
    expect(lastCall(calls).url).toBe("/api/v1/memory/search?q=a%26b%3Dc+%D0%B4&limit=5");
    expect(lastCall(calls).init.method).toBe("GET");
  });

  it("getMemoryStatus sends GET and validates the body", async () => {
    const status = {
      watcher: "running",
      notes: { indexed: 2, failed: 0 },
      chunks: 5,
      lastRun: null,
      recentErrors: [{ code: "watch_failed", at: "2026-12-08T10:00:00.000Z" }],
    };
    const { fetch, calls } = stubFetch(() => jsonResponse(status));

    expect(await createApiClient({ fetch }).getMemoryStatus()).toEqual(status);
    expect(lastCall(calls).url).toBe("/api/v1/memory/status");
    expect(lastCall(calls).init.method).toBe("GET");

    const bad = stubFetch(() => jsonResponse({ ...status, watcher: "weird" }));
    await expect(createApiClient({ fetch: bad.fetch }).getMemoryStatus()).rejects.toBeDefined();
  });

  it("getRun sends GET and parses sources, and rejects a bad run id before any call", async () => {
    const run = {
      id: RUN_ID,
      conversationId: CONVERSATION_ID,
      status: "completed",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
      error: null,
      finishReason: "stop",
      usage: null,
      userMessageId: "msg_1",
      assistantMessageId: "msg_2",
      sources: [{ type: "note", ref: "a.md", chunkId: "chk_1", contentHash: "a".repeat(64) }],
    };
    const { fetch, calls } = stubFetch(() => jsonResponse(run));
    const client = createApiClient({ fetch });

    expect(await client.getRun(RUN_ID)).toEqual(run);
    expect(lastCall(calls).url).toBe(`/api/v1/runs/${RUN_ID}`);
    expect(lastCall(calls).init.method).toBe("GET");
    await expect(client.getRun("../x")).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(1);
  });

  it("reindexMemory sends force=true only when asked", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ outcome: "already_running" }));
    const client = createApiClient({ fetch });

    await client.reindexMemory({ force: true });
    expect(lastCall(calls).url).toBe("/api/v1/memory/reindex?force=true");
    await client.reindexMemory({ force: false });
    expect(lastCall(calls).url).toBe("/api/v1/memory/reindex");
  });

  it("reindexMemory sends POST and parses both outcomes", async () => {
    const counts = {
      outcome: "completed",
      indexed: 1,
      unchanged: 2,
      removed: 0,
      failed: 0,
      skippedDeletion: false,
    };
    const { fetch, calls } = stubFetch(() => jsonResponse(counts));

    expect(await createApiClient({ fetch }).reindexMemory()).toEqual(counts);
    expect(lastCall(calls).url).toBe("/api/v1/memory/reindex");
    expect(lastCall(calls).init.method).toBe("POST");

    const running = stubFetch(() => jsonResponse({ outcome: "already_running" }));
    expect(await createApiClient({ fetch: running.fetch }).reindexMemory()).toEqual({
      outcome: "already_running",
    });
  });
});

describe("base URL", () => {
  it("prefixes the injected base URL", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation));

    await createApiClient({ fetch, baseUrl: "http://127.0.0.1:3000" }).getConversation(
      CONVERSATION_ID,
    );

    expect(lastCall(calls).url).toBe(
      `http://127.0.0.1:3000/api/v1/conversations/${CONVERSATION_ID}`,
    );
  });

  it("strips one trailing slash from the base URL", async () => {
    const { fetch, calls } = stubFetch(() =>
      jsonResponse({ status: "ok", version: "1", uptimeSeconds: 0 }),
    );

    await createApiClient({ fetch, baseUrl: "http://host/anton/" }).getHealth();

    expect(lastCall(calls).url).toBe("http://host/anton/api/v1/health");
  });

  it("uses the global fetch looked up at call time", async () => {
    const { fetch, calls } = stubFetch(() =>
      jsonResponse({ status: "ok", version: "1", uptimeSeconds: 0 }),
    );
    const client = createApiClient();
    vi.stubGlobal("fetch", fetch);

    await client.getHealth();

    expect(calls).toHaveLength(1);
  });
});

describe("id validation", () => {
  const badIds = ["", "conv_", "../x", "conv_a/b", "conv_a b", "run_01ABC", "conv_01ABC\n"];

  it.each(badIds)("rejects conversation id %j before any network call", async (id) => {
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation));
    const client = createApiClient({ fetch });

    await expect(client.getConversation(id)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(client.updateConversation(id, { title: "x" })).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
    await expect(client.listMessages(id)).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(client.sendMessage(id, "hi")).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });

  it.each(["", "run_", "../cancel", "run_a/b", "conv_01ABC"])(
    "rejects run id %j before any network call",
    async (id) => {
      const { fetch, calls } = stubFetch(() => jsonResponse({ outcome: "not_active" }));
      const client = createApiClient({ fetch });

      await expect(client.cancelRun(id)).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(() => client.streamRunEvents(id)).toThrow(InvalidArgumentError);
      expect(calls).toHaveLength(0);
      expect(readRunEvents).not.toHaveBeenCalled();
    },
  );

  it("InvalidArgumentError is a TypeError that names the argument, not its value", async () => {
    const client = createApiClient({ fetch: stubFetch(() => jsonResponse({})).fetch });

    const error = await client.getConversation("../secret").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TypeError);
    expect((error as InvalidArgumentError).argument).toBe("conversationId");
    expect((error as InvalidArgumentError).message).not.toContain("secret");
  });

  it("rejects a non-string message text locally", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ runId: RUN_ID }, 202));

    await expect(
      createApiClient({ fetch }).sendMessage(CONVERSATION_ID, 42 as unknown as string),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(calls).toHaveLength(0);
  });

  it("lets the server judge text content such as an empty string", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ runId: RUN_ID }, 202));

    await createApiClient({ fetch }).sendMessage(CONVERSATION_ID, "");

    expect(lastCall(calls).init.body).toBe('{"text":""}');
  });

  it("rejects an invalid requestTimeoutMs at construction", () => {
    expect(() => createApiClient({ requestTimeoutMs: 0 })).toThrow(InvalidArgumentError);
    expect(() => createApiClient({ requestTimeoutMs: Number.NaN })).toThrow(InvalidArgumentError);
  });
});

describe("error mapping", () => {
  it("maps a 400 envelope to ApiError with fields", async () => {
    const fields = [{ path: "body.text", code: "too_big" }];
    const { fetch } = stubFetch(() =>
      jsonResponse(errorEnvelope("validation_failed", { fields }), 400),
    );

    const error = await createApiClient({ fetch })
      .sendMessage(CONVERSATION_ID, "x")
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("validation_failed");
    expect((error as ApiError).fields).toEqual(fields);
    expect((error as ApiError).message).not.toContain(SERVER_TEXT);
  });

  it("maps 410 replay_gap to ReplayGapError", async () => {
    const { fetch } = stubFetch(() => jsonResponse(errorEnvelope("replay_gap"), 410));

    await expect(
      createApiClient({ fetch }).getConversation(CONVERSATION_ID),
    ).rejects.toBeInstanceOf(ReplayGapError);
  });

  it("maps a 5xx HTML page to no_error_envelope", async () => {
    const { fetch } = stubFetch(() => new Response("<html>Bad gateway</html>", { status: 502 }));

    const error = await createApiClient({ fetch })
      .getHealth()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect((error as UnexpectedResponseError).kind).toBe("no_error_envelope");
    expect((error as UnexpectedResponseError).status).toBe(502);
  });

  it("maps a rejected fetch to NetworkError and keeps the cause", async () => {
    const cause = new TypeError("fetch failed");
    const fetch: FetchLike = () => Promise.reject(cause);

    const error = await createApiClient({ fetch })
      .getHealth()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).cause).toBe(cause);
  });

  it("maps a response that fails the schema to invalid_body without echoing it", async () => {
    const { fetch } = stubFetch(() => jsonResponse({ status: "ok", leaked: SERVER_TEXT }));

    const error = await createApiClient({ fetch })
      .getHealth()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect((error as UnexpectedResponseError).kind).toBe("invalid_body");
    expect(JSON.stringify(error)).not.toContain(SERVER_TEXT);
    expect((error as UnexpectedResponseError).message).not.toContain(SERVER_TEXT);
  });

  it("maps a non-JSON 200 body to invalid_body", async () => {
    const { fetch } = stubFetch(() => new Response("not json", { status: 200 }));

    const error = await createApiClient({ fetch })
      .getHealth()
      .catch((caught: unknown) => caught);

    expect((error as UnexpectedResponseError).kind).toBe("invalid_body");
  });

  it("maps a response without a body to invalid_body", async () => {
    const { fetch } = stubFetch(() => new Response(null, { status: 200 }));

    const error = await createApiClient({ fetch })
      .getHealth()
      .catch((caught: unknown) => caught);

    expect((error as UnexpectedResponseError).kind).toBe("invalid_body");
  });

  it("accepts a legal messages page of 200 messages with 100,000 characters each", async () => {
    const items = Array.from({ length: 200 }, (_unused, index) => ({
      ...message,
      id: `msg_${String(index)}`,
      sequence: index + 1,
      text: "x".repeat(100_000),
      toolCalls: [],
      toolResult: null,
    }));
    const { fetch } = stubFetch(() => jsonResponse({ items, nextCursor: null }));

    const page = await createApiClient({ fetch }).listMessages(CONVERSATION_ID, { limit: 200 });

    expect(page.items).toHaveLength(200);
  });

  it("maps a body over the size cap to invalid_body", async () => {
    const oversized = "a".repeat(MAX_RESPONSE_BODY_BYTES + 1);
    const { fetch } = stubFetch(() => new Response(oversized, { status: 200 }));

    const error = await createApiClient({ fetch })
      .getHealth()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect((error as UnexpectedResponseError).kind).toBe("invalid_body");
  });
});

describe("request body and deadline robustness", () => {
  it("rejects a body that cannot be serialized with InvalidArgumentError and no fetch", async () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation));

    const errors = await Promise.all(
      [circular, { big: 1n }].map((body) =>
        createApiClient({ fetch })
          .createConversation(body as never)
          .catch((caught: unknown) => caught),
      ),
    );

    for (const error of errors) {
      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect((error as InvalidArgumentError).argument).toBe("body");
    }
    expect(calls).toHaveLength(0);
  });

  it("times out a fetch that ignores its signal", async () => {
    const timers = createManualTimers();
    const fetch: FetchLike = () => new Promise<Response>(() => undefined);

    const pending = createApiClient({ fetch, ...timers }).getHealth();
    timers.fireAll();

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NetworkError);
    expect(timers.pendingCount).toBe(0);
  });

  it("rejects with the caller's reason when a signal-ignoring fetch is aborted", async () => {
    const timers = createManualTimers();
    const fetch: FetchLike = () => new Promise<Response>(() => undefined);
    const controller = new AbortController();
    const reason = new DOMException("stop", "AbortError");

    const pending = createApiClient({ fetch, ...timers }).getHealth({ signal: controller.signal });
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it("times out a success body that never ends", async () => {
    const timers = createManualTimers();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const fetch: FetchLike = () =>
      Promise.resolve(
        new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
      );

    const pending = createApiClient({ fetch, ...timers }).getHealth();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    timers.fireAll();

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NetworkError);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
  });

  it("reports a timeout while the error body is read as NetworkError, not as an unexpected response", async () => {
    const timers = createManualTimers();
    // Like a real fetch: the body stream errors when the request signal aborts.
    const fetch: FetchLike = (_input, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            controller.error(new Error("aborted"));
          });
        },
      });
      return Promise.resolve(new Response(body, { status: 502 }));
    };

    const pending = createApiClient({ fetch, ...timers }).getHealth();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    timers.fireAll();

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NetworkError);
  });

  it("rethrows the caller's reason when it aborts while the error body is read", async () => {
    const timers = createManualTimers();
    const fetch: FetchLike = (_input, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            controller.error(new Error("aborted"));
          });
        },
      });
      return Promise.resolve(new Response(body, { status: 502 }));
    };
    const controller = new AbortController();
    const reason = new DOMException("stop", "AbortError");

    const pending = createApiClient({ fetch, ...timers }).getHealth({ signal: controller.signal });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });
});

describe("abort and timeout", () => {
  it("rethrows the caller's abort reason without calling fetch when already aborted", async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(conversation));
    const controller = new AbortController();
    const reason = new DOMException("stop", "AbortError");
    controller.abort(reason);

    await expect(
      createApiClient({ fetch }).getConversation(CONVERSATION_ID, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(calls).toHaveLength(0);
  });

  it("rethrows the caller's abort reason when aborted during the request", async () => {
    const timers = createManualTimers();
    const fetch = hangingFetch;
    const controller = new AbortController();
    const reason = new DOMException("stop", "AbortError");

    const pending = createApiClient({ fetch, ...timers }).getHealth({ signal: controller.signal });
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(timers.pendingCount).toBe(0);
  });

  it("surfaces a timeout as NetworkError with the fixed message", async () => {
    const timers = createManualTimers();
    const fetch = hangingFetch;

    const pending = createApiClient({ fetch, requestTimeoutMs: 50, ...timers }).getHealth();
    timers.fireAll();

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).message).toBe("The API could not be reached");
    expect(timers.pendingCount).toBe(0);
  });

  it("starts the deadline with the configured timeout", async () => {
    const setTimer = vi.fn(() => 1);
    const { fetch } = stubFetch(() =>
      jsonResponse({ status: "ok", version: "1", uptimeSeconds: 0 }),
    );

    await createApiClient({
      fetch,
      requestTimeoutMs: 1234,
      setTimer,
      clearTimer: vi.fn(),
    }).getHealth();

    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 1234);
  });

  it("defaults the deadline to 15 seconds and clears the timer on success", async () => {
    const setTimer = vi.fn(() => 7);
    const clearTimer = vi.fn();
    const { fetch } = stubFetch(() =>
      jsonResponse({ status: "ok", version: "1", uptimeSeconds: 0 }),
    );

    await createApiClient({ fetch, setTimer, clearTimer }).getHealth();

    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 15_000);
    expect(clearTimer).toHaveBeenCalledWith(7);
  });

  it("clears the timer when the request fails", async () => {
    const timers = createManualTimers();
    const { fetch } = stubFetch(() => jsonResponse(errorEnvelope("not_found"), 404));

    await createApiClient({ fetch, ...timers })
      .getHealth()
      .catch(() => undefined);

    expect(timers.pendingCount).toBe(0);
  });

  it("works with the default timers and does not leak them", async () => {
    vi.useFakeTimers();
    try {
      const { fetch } = stubFetch(() =>
        jsonResponse({ status: "ok", version: "1", uptimeSeconds: 0 }),
      );

      await createApiClient({ fetch }).getHealth();

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("streamRunEvents", () => {
  it("delegates to the SSE reader with deps and options", () => {
    const stream = (async function* () {})();
    vi.mocked(readRunEvents).mockReturnValue(stream);
    const { fetch } = stubFetch(() => jsonResponse({}));
    const random = () => 0.5;
    const timers = createManualTimers();
    const options: StreamOptions = { afterSeq: 4, signal: new AbortController().signal };

    const result = createApiClient({
      fetch,
      baseUrl: "http://host/",
      random,
      ...timers,
    }).streamRunEvents(RUN_ID, options);

    expect(result).toBe(stream);
    const [deps, runId, passedOptions] = vi.mocked(readRunEvents).mock.calls[0] ?? [];
    expect(runId).toBe(RUN_ID);
    expect(passedOptions).toBe(options);
    expect(deps?.baseUrl).toBe("http://host");
    expect(deps?.random).toBe(random);
    expect(deps?.setTimer).toBe(timers.setTimer);
    expect(deps?.clearTimer).toBe(timers.clearTimer);
  });

  it("passes a fetch that resolves the global lazily and defaults random to Math.random", async () => {
    vi.mocked(readRunEvents).mockReturnValue((async function* () {})());
    const client = createApiClient();
    client.streamRunEvents(RUN_ID);
    const [deps] = vi.mocked(readRunEvents).mock.calls[0] ?? [];
    const { fetch, calls } = stubFetch(() => jsonResponse({}));
    vi.stubGlobal("fetch", fetch);

    await deps?.fetch("/x");

    expect(deps?.random).toBe(Math.random);
    expect(calls).toHaveLength(1);
  });
});
