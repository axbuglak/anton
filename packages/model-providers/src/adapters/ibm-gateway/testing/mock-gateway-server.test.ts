import { afterEach, describe, expect, it } from "vitest";
import { startMockGateway } from "./mock-gateway-server.js";
import type { MockGateway, MockReply } from "./mock-gateway-server.js";

const API_KEY = "sk-test-key-not-real-0000";
const WAIT_STEP_MS = 60;
const SLOW_CLIENT_LIMIT_MS = 2000;

const started: MockGateway[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((gateway) => gateway.dispose()));
});

async function startWith(...replies: MockReply[]): Promise<MockGateway> {
  const gateway = await startMockGateway({ expectedApiKey: API_KEY, replies });
  started.push(gateway);
  return gateway;
}

function post(gateway: MockGateway, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`${gateway.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
}

async function readChunks(response: Response): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  if (response.body === null) {
    throw new Error("response has no body");
  }
  for await (const chunk of response.body) {
    // Node types a Response body chunk as any; the runtime value is always bytes.
    chunks.push(chunk as Uint8Array);
  }
  return chunks;
}

describe("by-mode replies", () => {
  const byMode: MockReply = {
    kind: "by-mode",
    complete: { kind: "respond", status: 200, json: { mode: "complete" } },
    stream: { kind: "stream", steps: [{ write: "data: streamed\n\n" }] },
  };

  it("answers JSON when the request does not ask for a stream", async () => {
    const gateway = await startWith(byMode);

    const response = await post(gateway, { stream: false });

    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ mode: "complete" });
  });

  it("answers an event stream when the request asks for one", async () => {
    const gateway = await startWith(byMode);

    const response = await post(gateway, { stream: true });

    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(await response.text()).toBe("data: streamed\n\n");
  });

  it("treats a missing stream flag as a complete request", async () => {
    const gateway = await startWith(byMode);

    const response = await post(gateway, { messages: [] });

    expect(await response.json()).toEqual({ mode: "complete" });
  });
});

describe("stream replies", () => {
  it("records the body and headers of a stream request like any other", async () => {
    const gateway = await startWith({ kind: "stream", steps: [] });

    await (await post(gateway, { stream: true, marker: "recorded" })).text();

    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]?.body).toEqual({ stream: true, marker: "recorded" });
    expect(gateway.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it("still answers 401 to a stream request with the wrong key", async () => {
    const gateway = await startWith({ kind: "stream", steps: [{ write: "data: x\n\n" }] });

    const response = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
      body: JSON.stringify({ stream: true }),
    });

    expect(response.status).toBe(401);
  });

  it("ends the answer when the steps run out", async () => {
    const gateway = await startWith({
      kind: "stream",
      steps: [{ write: "one" }, { wait: 1 }, { write: "two" }],
    });

    const response = await post(gateway, { stream: true });

    expect(await response.text()).toBe("onetwo");
  });

  it("flushes each write on its own, even inside a multi-byte character", async () => {
    // "€" is three bytes in UTF-8, so the write cuts it after the first byte.
    const bytes = new TextEncoder().encode("€");
    const gateway = await startWith({
      kind: "stream",
      steps: [{ write: bytes.slice(0, 1) }, { wait: WAIT_STEP_MS }, { write: bytes.slice(1) }],
    });

    const chunks = await readChunks(await post(gateway, { stream: true }));

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(Array.from(chunks[0] ?? [])).toEqual(Array.from(bytes.slice(0, 1)));
    expect(new TextDecoder().decode(Buffer.concat(chunks))).toBe("€");
  });

  it("pauses for a wait step before the next write", async () => {
    const gateway = await startWith({
      kind: "stream",
      steps: [{ write: "a" }, { wait: WAIT_STEP_MS }, { write: "b" }],
    });
    const response = await post(gateway, { stream: true });
    const startedAt = Date.now();

    await response.text();

    // Slightly under the wait, to allow for the first chunk arriving after the clock started.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(WAIT_STEP_MS / 2);
  });

  it("sends the headers and then nothing more on a stall, until the client aborts", async () => {
    const gateway = await startWith({
      kind: "stream",
      steps: [{ write: "first" }, { stall: true }],
    });
    const controller = new AbortController();

    const response = await post(gateway, { stream: true }, controller.signal);
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value as Uint8Array | undefined)).toBe("first");

    const second = reader?.read();
    const settled = await Promise.race([
      second?.then(() => "data"),
      new Promise((resolve) => {
        setTimeout(() => {
          resolve("quiet");
        }, WAIT_STEP_MS);
      }),
    ]);
    expect(settled).toBe("quiet");

    controller.abort();
    await expect(second).rejects.toThrow();
  });

  it("destroys the socket on a disconnect step", async () => {
    const gateway = await startWith({
      kind: "stream",
      steps: [{ write: "partial" }, { disconnect: true }],
    });

    const response = await post(gateway, { stream: true });

    await expect(response.text()).rejects.toThrow();
    await gateway.waitForClosedRequests(1);
  });
});

describe("client close observation", () => {
  it("counts an answer the client abandoned", async () => {
    const gateway = await startWith({ kind: "stream", steps: [{ write: "x" }, { stall: true }] });
    const controller = new AbortController();
    const response = await post(gateway, { stream: true }, controller.signal);
    await response.body?.getReader().read();
    expect(gateway.closedRequestCount()).toBe(0);

    controller.abort();

    await gateway.waitForClosedRequests(1);
    expect(gateway.closedRequestCount()).toBe(1);
  });

  it("counts a stalled generate request the client gave up on", async () => {
    const gateway = await startWith({ kind: "stall" });
    const controller = new AbortController();
    const pending = post(gateway, {}, controller.signal);
    pending.catch(() => undefined);
    await waitUntil(() => gateway.requests.length === 1);

    controller.abort();

    await gateway.waitForClosedRequests(1);
  });

  it("does not count answers that completed", async () => {
    const gateway = await startWith({ kind: "respond", status: 200, json: {} });

    await (await post(gateway, {})).text();

    expect(gateway.closedRequestCount()).toBe(0);
  });
});

describe("dispose", () => {
  it("closes a hanging stream quickly", async () => {
    const gateway = await startMockGateway({
      expectedApiKey: API_KEY,
      replies: [{ kind: "stream", steps: [{ write: "x" }, { stall: true }] }],
    });
    const response = await post(gateway, { stream: true });
    await response.body?.getReader().read();

    const startedAt = Date.now();
    await gateway.dispose();

    expect(Date.now() - startedAt).toBeLessThan(SLOW_CLIENT_LIMIT_MS);
  });
});

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + SLOW_CLIENT_LIMIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("condition not met in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
