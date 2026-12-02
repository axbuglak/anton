import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createFetchHttpClient } from "./fetch-http-client.js";
import { inspect } from "node:util";
import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type { HttpPostRequest } from "./http-client.js";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const servers: Server[] = [];

async function startServer(handler: Handler): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}/v1/chat/completions`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      resolve(body);
    });
  });
}

function dump(value: unknown): string {
  return inspect(value, { depth: null, showHidden: true });
}

describe("createFetchHttpClient", () => {
  const client = createFetchHttpClient();

  it("posts the body and headers and returns status, headers and the full text", async () => {
    let received = { method: "", auth: "", body: "" };
    const url = await startServer((request, response) => {
      void readBody(request).then((body) => {
        received = {
          method: request.method ?? "",
          auth: request.headers.authorization ?? "",
          body,
        };
        response.writeHead(200, { "x-litellm-response-cost": "0.5" });
        response.end('{"ok":true}');
      });
    });

    const result = await client.post({
      url,
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: '{"hello":"world"}',
      signal: AbortSignal.timeout(5000),
    });

    expect(received).toEqual({
      method: "POST",
      auth: "Bearer test-token",
      body: '{"hello":"world"}',
    });
    expect(result.status).toBe(200);
    expect(result.headers.get("x-litellm-response-cost")).toBe("0.5");
    expect(result.text).toBe('{"ok":true}');
  });

  it("returns an error status as a normal result", async () => {
    const url = await startServer((_request, response) => {
      response.writeHead(429, { "retry-after": "2" });
      response.end("limited");
    });

    const result = await client.post({
      url,
      headers: {},
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });

    expect(result.status).toBe(429);
    expect(result.headers.get("retry-after")).toBe("2");
    expect(result.text).toBe("limited");
  });

  it("maps a refused connection to HttpTransportError", async () => {
    const url = await startServer((_request, response) => {
      response.end();
    });
    const server = servers[0];
    server?.closeAllConnections();
    await new Promise<void>((resolve) => {
      server?.close(() => {
        resolve();
      });
    });

    await expect(
      client.post({ url, headers: {}, body: "{}", signal: AbortSignal.timeout(5000) }),
    ).rejects.toBeInstanceOf(HttpTransportError);
  });

  it("maps a connection reset in the middle of the body to HttpTransportError", async () => {
    const url = await startServer((_request, response) => {
      response.writeHead(200, { "content-length": "100" });
      response.write("partial");
      setTimeout(() => {
        response.destroy();
      }, 10);
    });

    await expect(
      client.post({ url, headers: {}, body: "{}", signal: AbortSignal.timeout(5000) }),
    ).rejects.toBeInstanceOf(HttpTransportError);
  });

  it("keeps only the error name and code as the cause, never the runtime's message", async () => {
    const token = "sk-planted-canary-1234567890";
    const runtimeError = Object.assign(new TypeError(`fetch failed ${token}`), {
      cause: Object.assign(new Error(`connect failed ${token}`), { code: "ECONNRESET" }),
    });
    const failing = createFetchHttpClient({ fetch: () => Promise.reject(runtimeError) });

    const error = await failing
      .post({
        url: "http://127.0.0.1:1/",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
        signal: AbortSignal.timeout(5000),
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpTransportError);
    expect((error as HttpTransportError).cause).toEqual({ name: "TypeError", code: "ECONNRESET" });
    expect(dump(error)).not.toContain(token);
  });

  it("drops a code that is not a short system code", async () => {
    const runtimeError = Object.assign(new Error("x"), { code: "a secret value with spaces" });
    const failing = createFetchHttpClient({ fetch: () => Promise.reject(runtimeError) });

    const error = await failing
      .post({
        url: "http://127.0.0.1:1/",
        headers: {},
        body: "{}",
        signal: AbortSignal.timeout(5000),
      })
      .catch((caught: unknown) => caught);

    expect((error as HttpTransportError).cause).toEqual({ name: "Error" });
  });

  it("does not leak a credential URL or a bad header value through the real fetch", async () => {
    const canary = "canary-pw-9f3a";
    const real = createFetchHttpClient();
    const attempts = [
      { url: `http://user:${canary}@127.0.0.1:1/`, headers: {} },
      { url: "http://127.0.0.1:1/", headers: { authorization: `Bearer ${canary}\nmore` } },
    ];

    for (const attempt of attempts) {
      const error = await real
        .post({ ...attempt, body: "{}", signal: AbortSignal.timeout(5000) })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(HttpTransportError);
      expect(dump(error)).not.toContain(canary);
    }
  });

  it("does not follow a redirect and hands the 3xx back as a result", async () => {
    let targetRequests = 0;
    const targetUrl = await startServer((_request, response) => {
      targetRequests += 1;
      response.end("{}");
    });
    const url = await startServer((_request, response) => {
      response.writeHead(307, { location: targetUrl });
      response.end();
    });

    const result = await client.post({
      url,
      headers: { authorization: "Bearer test-token" },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });

    expect(result.status).toBe(307);
    expect(targetRequests).toBe(0);
  });

  it("rejects a body whose content-length is above the cap without reading it", async () => {
    const capped = createFetchHttpClient({ maxResponseBytes: 10 });
    const url = await startServer((_request, response) => {
      response.writeHead(200, { "content-length": "100" });
      response.end("x".repeat(100));
    });

    await expect(
      capped.post({ url, headers: {}, body: "{}", signal: AbortSignal.timeout(5000) }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("stops a chunked body that grows past the cap", async () => {
    const capped = createFetchHttpClient({ maxResponseBytes: 10 });
    const url = await startServer((_request, response) => {
      response.writeHead(200);
      response.write("x".repeat(8));
      response.write("x".repeat(8));
      response.end();
    });

    await expect(
      capped.post({ url, headers: {}, body: "{}", signal: AbortSignal.timeout(5000) }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("accepts a body exactly at the cap, multi-byte text included", async () => {
    const capped = createFetchHttpClient({ maxResponseBytes: 6 });
    const url = await startServer((_request, response) => {
      response.end("äöü");
    });

    const result = await capped.post({
      url,
      headers: {},
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });

    expect(result.text).toBe("äöü");
  });

  it("lets an abort during the wait pass through unchanged", async () => {
    const url = await startServer(() => {
      // never answers
    });
    const controller = new AbortController();

    const pending = client.post({ url, headers: {}, body: "{}", signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 20);

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(HttpTransportError);
    expect((error as Error).name).toBe("AbortError");
  });

  it("lets the deadline abort a body that stalls after the headers", async () => {
    const url = await startServer((_request, response) => {
      response.writeHead(200, { "content-length": "100" });
      response.write("partial");
    });

    const error = await client
      .post({ url, headers: {}, body: "{}", signal: AbortSignal.timeout(100) })
      .catch((caught: unknown) => caught);

    expect(error).not.toBeInstanceOf(HttpTransportError);
    expect((error as Error).name).toBe("TimeoutError");
  });
});

describe("createFetchHttpClient openStream", () => {
  const client = createFetchHttpClient();
  const decoder = new TextDecoder();

  function streamRequest(url: string, signal: AbortSignal): HttpPostRequest {
    return { url, headers: {}, body: "{}", signal };
  }

  async function collectText(body: AsyncIterable<Uint8Array>): Promise<string[]> {
    const chunks: string[] = [];
    for await (const chunk of body) {
      chunks.push(decoder.decode(chunk));
    }
    return chunks;
  }

  /** Resolves when the server sees the client's socket close. */
  function watchSocketClose(): { closed: Promise<void>; onRequest: Handler } {
    let markClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const onRequest: Handler = (request, response) => {
      request.socket.once("close", markClosed);
      response.writeHead(200);
      response.write("data: first\n\n");
    };
    return { closed, onRequest };
  }

  it("hands over the headers before the body ends and yields the chunks in order", async () => {
    const url = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: one\n\n");
      setTimeout(() => {
        response.write("data: two\n\n");
        setTimeout(() => {
          response.end("data: [DONE]\n\n");
        }, 20);
      }, 20);
    });

    const result = await client.openStream(streamRequest(url, AbortSignal.timeout(5000)));

    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe("text/event-stream");
    const text = (await collectText(result.body)).join("");
    expect(text).toBe("data: one\n\ndata: two\n\ndata: [DONE]\n\n");
  });

  it("returns a non-2xx status with an empty body and never surfaces the server body", async () => {
    const canary = "sk-echoed-canary-5566";
    const url = await startServer((_request, response) => {
      response.writeHead(401, { "retry-after": "3" });
      response.end(`bad key ${canary}`);
    });

    const result = await client.openStream(streamRequest(url, AbortSignal.timeout(5000)));

    expect(result.status).toBe(401);
    expect(result.headers.get("retry-after")).toBe("3");
    expect(await collectText(result.body)).toEqual([]);
    expect(dump(result)).not.toContain(canary);
  });

  it("does not follow a redirect and hands the 3xx back with an empty body", async () => {
    let targetRequests = 0;
    const targetUrl = await startServer((_request, response) => {
      targetRequests += 1;
      response.end("{}");
    });
    const url = await startServer((_request, response) => {
      response.writeHead(307, { location: targetUrl });
      response.end();
    });

    const result = await client.openStream(streamRequest(url, AbortSignal.timeout(5000)));

    expect(result.status).toBe(307);
    expect(await collectText(result.body)).toEqual([]);
    expect(targetRequests).toBe(0);
  });

  it("rejects the body iterator with the abort reason and closes the connection", async () => {
    const watcher = watchSocketClose();
    const url = await startServer(watcher.onRequest);
    const controller = new AbortController();
    const reason = new Error("caller gave up");

    const result = await client.openStream(streamRequest(url, controller.signal));
    const iterator = result.body[Symbol.asyncIterator]();
    await iterator.next();
    controller.abort(reason);

    await expect(iterator.next()).rejects.toBe(reason);
    await watcher.closed;
  });

  it("closes the connection when the consumer leaves the loop early", async () => {
    const watcher = watchSocketClose();
    const url = await startServer(watcher.onRequest);

    const result = await client.openStream(streamRequest(url, AbortSignal.timeout(5000)));
    for await (const chunk of result.body) {
      expect(decoder.decode(chunk)).toBe("data: first\n\n");
      break;
    }

    await watcher.closed;
  });

  it("lets the deadline abort a stream that stalls after the headers", async () => {
    const url = await startServer((_request, response) => {
      response.writeHead(200);
      response.write("partial");
    });

    const result = await client.openStream(streamRequest(url, AbortSignal.timeout(100)));
    const error = await collectText(result.body).catch((caught: unknown) => caught);

    expect(error).not.toBeInstanceOf(HttpTransportError);
    expect((error as Error).name).toBe("TimeoutError");
  });

  it("lets an abort before the headers pass through unchanged", async () => {
    const url = await startServer(() => {
      // never answers
    });
    const controller = new AbortController();

    const pending = client.openStream(streamRequest(url, controller.signal));
    setTimeout(() => {
      controller.abort();
    }, 20);

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(HttpTransportError);
    expect((error as Error).name).toBe("AbortError");
  });

  it("rejects a body whose content-length is above the cap", async () => {
    const capped = createFetchHttpClient({ maxResponseBytes: 10 });
    const url = await startServer((_request, response) => {
      response.writeHead(200, { "content-length": "100" });
      response.end("x".repeat(100));
    });

    const result = await capped.openStream(streamRequest(url, AbortSignal.timeout(5000)));

    await expect(collectText(result.body)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("stops a chunked body that grows past the cap", async () => {
    const capped = createFetchHttpClient({ maxResponseBytes: 10 });
    const url = await startServer((_request, response) => {
      response.writeHead(200);
      response.write("x".repeat(8));
      setTimeout(() => {
        response.write("x".repeat(8));
      }, 20);
    });

    const result = await capped.openStream(streamRequest(url, AbortSignal.timeout(5000)));

    await expect(collectText(result.body)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("maps a socket destroyed mid-body to HttpTransportError without the runtime's details", async () => {
    const canary = "partial-body-canary-8431";
    const url = await startServer((_request, response) => {
      response.writeHead(200, { "content-length": "1000" });
      response.write(canary);
      setTimeout(() => {
        response.destroy();
      }, 20);
    });

    const result = await client.openStream(streamRequest(url, AbortSignal.timeout(5000)));
    const error = await collectText(result.body).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HttpTransportError);
    expect(dump((error as HttpTransportError).cause)).not.toContain(canary);
    const causeKeys = Object.keys((error as HttpTransportError).cause ?? {});
    expect(causeKeys.every((key) => key === "name" || key === "code")).toBe(true);
    expect(dump(error)).not.toContain(canary);
  });

  it("maps a refused connection before the headers to HttpTransportError", async () => {
    const url = await startServer((_request, response) => {
      response.end();
    });
    const server = servers[0];
    server?.closeAllConnections();
    await new Promise<void>((resolve) => {
      server?.close(() => {
        resolve();
      });
    });

    await expect(
      client.openStream(streamRequest(url, AbortSignal.timeout(5000))),
    ).rejects.toBeInstanceOf(HttpTransportError);
  });
});
