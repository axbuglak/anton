import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { isAntonUnauthorized, probeTcp, resolveOutPath, verifyExposure } from "./probe.mjs";

const servers = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

function listen(server) {
  servers.push(server);
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
  );
}

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((done) => server.close(done));
  servers.pop();
  return port;
}

const front = (handler) => listen(http.createServer(handler));
const unauthorized = (request, response) => {
  response.statusCode = request.url.startsWith("/api/") ? 401 : 404;
  response.end(
    JSON.stringify({ error: { code: "unauthorized", message: "Authentication is required." } }),
  );
};

describe("verifyExposure", () => {
  it("passes when only the front answers and it rejects anonymous API calls", async () => {
    const frontPort = await front(unauthorized);
    const appPort = await freePort();
    const result = await verifyExposure({
      host: "127.0.0.1",
      appPort,
      frontPort,
      frontScheme: "http",
      neverPorts: [await freePort()],
    });
    expect(result.ok).toBe(true);
    expect(result.ports.map((row) => [row.role.split(" ")[0], row.state])).toEqual([
      ["app", "refused"],
      ["https", "open"],
      ["never", "refused"],
    ]);
    expect(JSON.parse(JSON.stringify(result)).host).toBe("127.0.0.1");
  });

  it("fails when the plain app port answers", async () => {
    const frontPort = await front(unauthorized);
    const appPort = await front(unauthorized);
    const result = await verifyExposure({
      host: "127.0.0.1",
      appPort,
      frontPort,
      frontScheme: "http",
      neverPorts: [],
    });
    expect(result.ok).toBe(false);
    expect(result.ports[0]).toMatchObject({ port: appPort, state: "open", ok: false });
  });

  it("fails when a never-reachable port answers", async () => {
    const frontPort = await front(unauthorized);
    const other = await front(unauthorized);
    const result = await verifyExposure({
      host: "127.0.0.1",
      appPort: await freePort(),
      frontPort,
      frontScheme: "http",
      neverPorts: [other],
    });
    expect(result.ok).toBe(false);
    expect(result.ports.find((row) => row.port === other)?.ok).toBe(false);
  });

  it("fails when the front is closed (nothing to reach) and when it answers an anonymous call", async () => {
    const closed = await verifyExposure({
      host: "127.0.0.1",
      appPort: await freePort(),
      frontPort: await freePort(),
      frontScheme: "http",
      neverPorts: [],
    });
    expect(closed.ok).toBe(false);

    const open = await front((_request, response) => response.end("{}"));
    const answering = await verifyExposure({
      host: "127.0.0.1",
      appPort: await freePort(),
      frontPort: open,
      frontScheme: "http",
      neverPorts: [],
    });
    expect(answering.front.checks[0]).toMatchObject({ observed: 200, ok: false });
    expect(answering.ok).toBe(false);
  });

  it("fails when a SQLite file is served", async () => {
    const leaking = await front((request, response) => {
      if (request.url === "/anton.sqlite") return response.end("SQLite format 3\u0000rest");
      unauthorized(request, response);
    });
    const result = await verifyExposure({
      host: "127.0.0.1",
      appPort: await freePort(),
      frontPort: leaking,
      frontScheme: "http",
      neverPorts: [],
    });
    expect(result.ok).toBe(false);
    expect(
      result.front.checks.find((check) => check.name.includes("/anton.sqlite"))?.observed,
    ).toBe("SQLite file");
  });

  it("does not probe the app or front port twice as a never port", async () => {
    const frontPort = await front(unauthorized);
    const appPort = await freePort();
    const result = await verifyExposure({
      host: "127.0.0.1",
      appPort,
      frontPort,
      frontScheme: "http",
      neverPorts: [appPort, frontPort],
    });
    expect(result.ports).toHaveLength(2);
    expect(result.ok).toBe(true);
  });
});

describe("front check shape and TCP states", () => {
  it("fails when another service answers 401 with a different body", async () => {
    const other = await front((_request, response) => {
      response.statusCode = 401;
      response.end("nope");
    });
    const result = await verifyExposure({
      host: "127.0.0.1",
      appPort: await freePort(),
      frontPort: other,
      frontScheme: "http",
      neverPorts: [],
    });
    expect(result.front.checks[0]?.ok).toBe(false);
    expect(isAntonUnauthorized({ status: 401, body: "{}" })).toBe(false);
  });

  it("records refused apart from filtered, and a timeout is not an open port", async () => {
    expect((await probeTcp("127.0.0.1", await freePort())).state).toBe("refused");
    // A connection that never completes: 192.0.2.1 is reserved documentation space (TEST-NET-1).
    const slow = await probeTcp("192.0.2.1", 9, 150);
    expect(["filtered", "error"]).toContain(slow.state);
    const result = await verifyExposure(
      { host: "x", appPort: 1, frontPort: 2, frontScheme: "http", neverPorts: [] },
      {
        probeTcp: async () => ({ state: "error", detail: "ENETUNREACH" }),
        getOnce: async () => ({ error: "x" }),
      },
    );
    expect(result.ports[0]).toMatchObject({ state: "error", detail: "ENETUNREACH", ok: false });
    const filtered = await verifyExposure(
      { host: "x", appPort: 1, frontPort: 2, frontScheme: "http", neverPorts: [] },
      { probeTcp: async () => ({ state: "filtered" }), getOnce: async () => ({ error: "x" }) },
    );
    expect(filtered.ports[0]).toMatchObject({ state: "filtered", ok: true });
  });
});

describe("resolveOutPath", () => {
  const root = "/repo";
  it("accepts a path inside storage", () => {
    expect(resolveOutPath(root, "storage/exposure/a.json")).toBe("/repo/storage/exposure/a.json");
  });
  it.each(["/tmp/a.json", "../a.json", "storage/../a.json", "storage", "other/a.json"])(
    "rejects %s",
    (value) => {
      expect(() => resolveOutPath(root, value)).toThrow("inside storage/");
    },
  );
});
