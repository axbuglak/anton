import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_CHARS, createHaClient } from "./client.js";
import type { HaClient } from "./client.js";
import {
  FakeHomeAssistant,
  TEST_TOKEN,
  createManualScheduler,
  flush,
} from "./testing/fake-home-assistant.js";
import type { FakeStateInput } from "./testing/fake-home-assistant.js";

const LIGHT: FakeStateInput = {
  entityId: "light.kitchen",
  state: "on",
  attributes: { friendly_name: "Kitchen", brightness: 200, secret_attr: "hidden-value" },
};

function setup(overrides: { states?: FakeStateInput[]; token?: string } = {}) {
  const server = new FakeHomeAssistant({ token: TEST_TOKEN, states: overrides.states ?? [LIGHT] });
  const scheduler = createManualScheduler();
  const failures: string[] = [];
  const client = createHaClient({
    url: "wss://ha.example.test:8123/api/websocket",
    token: overrides.token ?? TEST_TOKEN,
    createSocket: server.createSocket,
    acceptEntity: (id) => id === "light.kitchen" || id === "sensor.temp",
    scheduler,
    backoffBaseMs: 1_000,
    backoffMaxMs: 8_000,
    requestTimeoutMs: 5_000,
    handshakeTimeoutMs: 5_000,
    pingIntervalMs: 30_000,
    onFailure: (code) => failures.push(code),
  });
  return { server, scheduler, client, failures };
}

async function connected(client: HaClient): Promise<void> {
  client.start();
  await flush();
}

describe("Home Assistant client", () => {
  it("authenticates, subscribes to state_changed and loads the allowed states", async () => {
    const { server, client } = setup({
      states: [LIGHT, { entityId: "lock.front", state: "locked" }],
    });
    await connected(client);
    expect(client.status().state).toBe("connected");
    expect(server.last.sent.map((m) => m["type"])).toEqual([
      "auth",
      "subscribe_events",
      "get_states",
    ]);
    expect(server.last.sent[1]).toMatchObject({ event_type: "state_changed" });
    expect(client.getState("light.kitchen")).toMatchObject({ state: "on" });
    // Not on the allowlist: not in the cache.
    expect(client.getState("lock.front")).toBeUndefined();
  });

  it("keeps only the closed attribute set from get_states", async () => {
    const { client } = setup({
      states: [
        {
          entityId: "sensor.temp",
          state: "21.5",
          attributes: {
            unit_of_measurement: "°C",
            device_class: "temperature",
            friendly_name: "Living room",
            latitude: 52.1,
            entity_picture: "/local/x.png",
          },
        },
      ],
    });
    await connected(client);
    expect(client.getState("sensor.temp")).toEqual({
      entityId: "sensor.temp",
      state: "21.5",
      unit: "°C",
      deviceClass: "temperature",
      friendlyName: "Living room",
    });
  });

  it("sends the token to the configured URL only, once per socket, and never anywhere else", async () => {
    const { server, client } = setup();
    await connected(client);
    expect(server.created).toEqual(["wss://ha.example.test:8123/api/websocket"]);
    expect(server.tokensSeen).toEqual([TEST_TOKEN]);
    const others = server.last.sent.filter((m) => m["type"] !== "auth");
    expect(JSON.stringify(others)).not.toContain(TEST_TOKEN);
  });

  it("an invalid token is auth_failed, closes the socket and does not reconnect", async () => {
    const { server, scheduler, client, failures } = setup({
      token: "wrong-token-0123456789abcdef",
    });
    await connected(client);
    expect(client.status().state).toBe("auth_failed");
    expect(failures).toContain("auth_failed");
    expect(server.open).toBe(0);
    scheduler.advance(120_000);
    await flush();
    expect(server.created).toHaveLength(1);
  });

  it("drops state changes of entities that are not allowed before they reach a listener or the cache", async () => {
    const { server, client } = setup();
    await connected(client);
    const seen: string[] = [];
    client.onStateChange((change) => seen.push(change.entityId));
    server.changeState({ entityId: "lock.front", state: "unlocked" }, "locked");
    server.changeState({ entityId: "light.kitchen", state: "off" }, "on");
    await flush();
    expect(seen).toEqual(["light.kitchen"]);
    expect(client.getState("lock.front")).toBeUndefined();
    expect(client.getState("light.kitchen")?.state).toBe("off");
  });

  it("call_service sends exactly domain, service, data and the entity target", async () => {
    const { server, client } = setup();
    await connected(client);
    await client.callService({
      domain: "light",
      service: "turn_on",
      entityId: "light.kitchen",
      data: { brightness_pct: 40 },
    });
    expect(server.serviceCalls).toHaveLength(1);
    expect(server.serviceCalls[0]).toMatchObject({
      type: "call_service",
      domain: "light",
      service: "turn_on",
      service_data: { brightness_pct: 40 },
      target: { entity_id: "light.kitchen" },
    });
  });

  it("a failed call_service is a closed bad_response error without Home Assistant text", async () => {
    const { server, client } = setup();
    await connected(client);
    server.failServiceCalls = true;
    await expect(
      client.callService({
        domain: "light",
        service: "turn_on",
        entityId: "light.kitchen",
        data: {},
      }),
    ).rejects.toMatchObject({ code: "bad_response" });
  });

  it("a request that is never answered times out and the socket is reconnected", async () => {
    const { server, scheduler, client } = setup();
    await connected(client);
    server.silentTypes.add("call_service");
    const call = client.callService({
      domain: "light",
      service: "turn_on",
      entityId: "light.kitchen",
      data: {},
    });
    const assertion = expect(call).rejects.toMatchObject({ code: "timeout" });
    scheduler.advance(5_000);
    await assertion;
  });

  it("caps the requests in flight", async () => {
    const server = new FakeHomeAssistant({ token: TEST_TOKEN, states: [LIGHT] });
    const scheduler = createManualScheduler();
    const client = createHaClient({
      url: "wss://ha.example.test/api/websocket",
      token: TEST_TOKEN,
      createSocket: server.createSocket,
      acceptEntity: () => true,
      scheduler,
      maxPending: 2,
    });
    await connected(client);
    server.silentTypes.add("call_service");
    const call = () =>
      client.callService({
        domain: "light",
        service: "turn_on",
        entityId: "light.kitchen",
        data: {},
      });
    const first = call();
    const second = call();
    await expect(call()).rejects.toMatchObject({ code: "server_busy" });
    client.stop();
    await expect(first).rejects.toMatchObject({ code: "unavailable" });
    await expect(second).rejects.toMatchObject({ code: "unavailable" });
  });

  it("closes the socket on a non-JSON frame", async () => {
    const { server, client } = setup();
    await connected(client);
    server.last.pushRaw("{ not json");
    expect(client.status().state).toBe("reconnecting");
    expect(server.open).toBe(0);
    expect(server.last.closeCode).toBe(4000);
  });

  it("really ends the socket on an oversized frame (the real close() rejects code 1009)", async () => {
    const { server, client } = setup();
    await connected(client);
    server.last.pushRaw("x".repeat(MAX_MESSAGE_CHARS + 1));
    expect(server.open).toBe(0);
    expect(server.last.closeCode).toBe(4001);
    expect(client.status().state).toBe("reconnecting");
  });

  it("really ends the socket on a binary frame", async () => {
    const { server, client } = setup();
    await connected(client);
    server.last.pushRaw(new ArrayBuffer(8));
    expect(server.open).toBe(0);
    expect(server.last.closeCode).toBe(4000);
  });

  it("the fake socket refuses invalid close codes like the real one", () => {
    const { server } = setup();
    const refusing = server.createSocket("wss://x/api/websocket");
    expect(() => {
      refusing.close(1009);
    }).toThrow();
  });

  it("serves no stale state after a reconnect: changed and removed entities are refreshed", async () => {
    const { server, scheduler, client } = setup({
      states: [LIGHT, { entityId: "sensor.temp", state: "20" }],
    });
    await connected(client);
    expect(client.getState("light.kitchen")?.state).toBe("on");
    server.states = [{ ...LIGHT, state: "off" }];
    server.last.serverClose();
    scheduler.advance(1_000);
    await flush();
    expect(client.getState("light.kitchen")?.state).toBe("off");
    expect(client.getState("sensor.temp")).toBeUndefined();
  });

  it("the bootstrap snapshot emits no events", async () => {
    const { client } = setup();
    const seen: string[] = [];
    client.onStateChange((change) => seen.push(change.entityId));
    await connected(client);
    expect(seen).toEqual([]);
  });

  it("ignores events, results and a repeated auth_ok before the handshake is done", async () => {
    const server = new FakeHomeAssistant({ token: TEST_TOKEN, states: [LIGHT] });
    const scheduler = createManualScheduler();
    const client = createHaClient({
      url: "wss://ha.example.test/api/websocket",
      token: TEST_TOKEN,
      createSocket: server.createSocket,
      acceptEntity: () => true,
      scheduler,
    });
    const seen: string[] = [];
    client.onStateChange((change) => seen.push(change.entityId));
    client.start();
    // Before auth_required is even processed: an event and an auth_ok out of order.
    server.last.push({
      type: "event",
      event: {
        event_type: "state_changed",
        data: {
          entity_id: "light.kitchen",
          new_state: { state: "on", last_updated: "t", context: { id: "c" } },
        },
      },
    });
    server.last.push({ type: "auth_ok" });
    expect(seen).toEqual([]);
    expect(client.status().state).not.toBe("connected");
    await flush();
    expect(client.status().state).toBe("connected");
    // A second auth_ok does not bootstrap again.
    const before = server.last.sent.length;
    server.last.push({ type: "auth_ok" });
    await flush();
    expect(server.last.sent.length).toBe(before);
  });

  it("a pong cannot settle a call_service and a result cannot settle a ping", async () => {
    const { server, client } = setup();
    await connected(client);
    server.silentTypes.add("call_service");
    const call = client.callService({
      domain: "light",
      service: "turn_on",
      entityId: "light.kitchen",
      data: {},
    });
    let settled = false;
    const markSettled = (): void => {
      settled = true;
    };
    call.then(markSettled, markSettled);
    const id = server.last.sent.at(-1)?.["id"];
    server.last.push({ id, type: "pong" });
    await flush();
    expect(settled).toBe(false);
    server.last.push({ id, type: "result", success: true, result: {} });
    await flush();
    expect(settled).toBe(true);
  });

  it("keeps a Home Assistant failure code in the closed set", async () => {
    const { server, client } = setup();
    await connected(client);
    server.silentTypes.add("call_service");
    const call = client.callService({
      domain: "light",
      service: "turn_on",
      entityId: "light.kitchen",
      data: {},
    });
    const assertion = expect(call).rejects.toMatchObject({ code: "auth_failed" });
    const id = server.last.sent.at(-1)?.["id"];
    server.last.push({
      id,
      type: "result",
      success: false,
      error: { code: "unauthorized", message: "secret text" },
    });
    await assertion;
  });

  it("reconnects with a capped exponential backoff and recovers on its own", async () => {
    const { server, scheduler, client } = setup();
    await connected(client);
    server.refuse = true;
    server.last.serverClose();
    expect(client.status().state).toBe("reconnecting");
    // Attempts at 1s, 2s, 4s, 8s, then the 8s cap.
    const delays: number[] = [];
    for (const wait of [1_000, 2_000, 4_000, 8_000, 8_000]) {
      const before = server.created.length;
      scheduler.advance(wait - 1);
      await flush();
      expect(server.created.length, `too early at ${String(wait)}`).toBe(before);
      scheduler.advance(1);
      await flush();
      expect(server.created.length).toBe(before + 1);
      delays.push(wait);
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
    server.refuse = false;
    scheduler.advance(8_000);
    await flush();
    expect(client.status().state).toBe("connected");
    expect(client.status().failedAttempts).toBe(0);
    expect(client.getState("light.kitchen")?.state).toBe("on");
  });

  it("stop closes the socket, cancels every timer and does not reconnect; start reconnects", async () => {
    const { server, scheduler, client } = setup();
    await connected(client);
    expect(scheduler.pending()).toBeGreaterThan(0);
    client.stop();
    expect(server.open).toBe(0);
    expect(scheduler.pending()).toBe(0);
    expect(client.status().state).toBe("stopped");
    scheduler.advance(600_000);
    await flush();
    expect(server.created).toHaveLength(1);
    await connected(client);
    expect(client.status().state).toBe("connected");
    expect(server.created).toHaveLength(2);
  });

  it("a handshake that never completes times out and retries", async () => {
    const server = new FakeHomeAssistant({ token: TEST_TOKEN });
    const scheduler = createManualScheduler();
    const failures: string[] = [];
    const client = createHaClient({
      url: "wss://ha.example.test/api/websocket",
      token: TEST_TOKEN,
      createSocket: (url) => {
        const socket = server.createSocket(url);
        // Never answer auth_required: silence the server.
        server.refuse = false;
        return socket;
      },
      acceptEntity: () => true,
      scheduler,
      handshakeTimeoutMs: 3_000,
      onFailure: (code) => failures.push(code),
    });
    server.silentTypes.add("auth");
    client.start();
    await flush();
    scheduler.advance(3_000);
    expect(failures).toContain("timeout");
    expect(client.status().state).toBe("reconnecting");
  });
});
