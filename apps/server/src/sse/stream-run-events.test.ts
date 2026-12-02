import { EventBusError } from "@anton/domain";
import type { AntonEvent } from "@anton/domain";
import { isTerminalEvent } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app/build-app.js";
import type { ErrorBody } from "../app/error-handling.js";
import { createPinoLogger } from "../logging/create-logger.js";
import { registerSseShutdown } from "./register-sse-shutdown.js";
import { createSseConnectionRegistry } from "./sse-connection-registry.js";
import { streamRunEvents, type StreamRunEventsDependencies } from "./stream-run-events.js";
import {
  ManualScheduler,
  StubEventBus,
  makeDelta,
  makeEvent,
  waitUntil,
} from "./sse.test-support.js";
import { TEST_ACCESS_POLICY } from "../app/access-policy.test-support.js";

const TEST_TIMEOUT_MS = 10_000;
const RUN_ID = "run_1";

interface Harness {
  readonly app: FastifyInstance;
  readonly bus: StubEventBus;
  readonly scheduler: ManualScheduler;
  readonly registry: ReturnType<typeof createSseConnectionRegistry>;
  readonly port: number;
}

interface HarnessOptions {
  readonly maxConnections?: number;
  readonly streamOptions?: Partial<StreamRunEventsDependencies>;
  readonly withShutdown?: boolean;
  /** Runs inside the route before the stream starts, like a route that loads something first. */
  readonly beforeStream?: () => Promise<void>;
}

async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const bus = new StubEventBus();
  const scheduler = new ManualScheduler();
  const registry = createSseConnectionRegistry({ maxConnections: options.maxConnections ?? 32 });
  const app = buildApp({
    loggerInstance: createPinoLogger({ level: "silent" }),
    version: "0.0.0",
    now: () => 0,
    access: TEST_ACCESS_POLICY,
  });
  if (options.withShutdown === true) {
    registerSseShutdown(app, registry);
  }
  app.get<{ Params: { runId: string } }>("/runs/:runId/events", async (request, reply) => {
    await options.beforeStream?.();
    await streamRunEvents(
      request,
      reply,
      { bus, registry, scheduleInterval: scheduler.schedule, ...options.streamOptions },
      { runId: request.params.runId },
    );
    return reply;
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address() as AddressInfo;
  return { app, bus, scheduler, registry, port: address.port };
}

interface SseClient {
  readonly response: Promise<http.IncomingMessage>;
  readonly text: () => string;
  readonly ended: Promise<void>;
  abort(): void;
}

interface ConnectOptions {
  /** False leaves the response unread, like a client that stopped reading. */
  readonly read?: boolean;
}

function connect(
  port: number,
  headers: http.OutgoingHttpHeaders = {},
  { read = true }: ConnectOptions = {},
): SseClient {
  let received = "";
  let settleEnded: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    settleEnded = resolve;
  });
  const request = http.get(
    { host: "127.0.0.1", port, path: `/runs/${RUN_ID}/events`, headers, agent: false },
    () => undefined,
  );
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    request.once("response", (incoming) => {
      incoming.setEncoding("utf8");
      if (read) {
        incoming.on("data", (chunk: string) => {
          received += chunk;
        });
      }
      incoming.on("end", settleEnded);
      incoming.on("close", settleEnded);
      resolve(incoming);
    });
    request.once("error", (error) => {
      settleEnded();
      reject(error);
    });
  });
  response.catch(() => undefined);
  return { response, text: () => received, ended, abort: () => request.destroy() };
}

function frameIds(text: string): number[] {
  return [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
}

function subscribed(
  replay: readonly AntonEvent[] = [],
  runEnded = replay.some((event) => isTerminalEvent(event)),
) {
  return {
    status: "subscribed" as const,
    replay,
    runEnded,
    subscription: { unsubscribe: () => undefined },
  };
}

const BIG_TEXT = "x".repeat(65_536);
const BIG_REPLAY_EVENTS = 40;
// About 8 MB: more than loopback socket buffers can absorb, so a client that does not read
// really leaves the writer blocked.
const HUGE_REPLAY_EVENTS = 120;

// Far more than the kernel socket buffers hold, so a client that does not read blocks the writer.
function bigReplay(withTerminal: boolean, eventCount = BIG_REPLAY_EVENTS): AntonEvent[] {
  const events = [makeEvent(1, "run.started")];
  for (let seq = 2; seq <= eventCount; seq += 1) events.push(makeDelta(seq, BIG_TEXT));
  if (withTerminal) events.push(makeEvent(eventCount + 1, "run.completed"));
  return events;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe("streamRunEvents", () => {
  let harness: Harness | undefined;
  let clients: SseClient[] = [];

  afterEach(async () => {
    for (const client of clients) {
      client.abort();
    }
    clients = [];
    await harness?.app.close();
    harness = undefined;
  });

  function open(headers?: http.OutgoingHttpHeaders, options?: ConnectOptions): SseClient {
    if (harness === undefined) {
      throw new Error("start the harness first");
    }
    const client = connect(harness.port, headers, options);
    clients.push(client);
    return client;
  }

  async function expectNoLeaks(current: Harness): Promise<void> {
    await waitUntil(() => current.bus.subscriberCount === 0 && current.registry.size === 0);
    expect(current.scheduler.activeCount).toBe(0);
  }

  it(
    "sends SSE headers, the retry hint, the replay and then ends after the terminal event",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(1, "run.started"), makeEvent(2, "run.completed")]);

      const client = open({ "x-request-id": "trace-1" });
      const response = await client.response;
      await client.ended;

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
      expect(response.headers["cache-control"]).toBe("no-cache, no-transform");
      expect(response.headers["x-accel-buffering"]).toBe("no");
      expect(response.headers["x-request-id"]).toBe("trace-1");
      expect(client.text().startsWith("retry: 3000\n\n")).toBe(true);
      expect(frameIds(client.text())).toEqual([1, 2]);
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "delivers replay then live events in order and ends after the terminal event",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(1, "run.started")]);
      const client = open();
      await waitUntil(() => harness?.bus.subscriberCount === 1);

      harness.bus.emit(makeEvent(2));
      harness.bus.emit(makeEvent(3));
      harness.bus.emit(makeEvent(4, "run.completed"));
      await client.ended;

      expect(frameIds(client.text())).toEqual([1, 2, 3, 4]);
      expect(client.text()).toContain("event: run.completed");
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "passes Last-Event-ID to the bus as afterSeq",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(6, "run.cancelled")]);

      const client = open({ "last-event-id": "5" });
      await client.ended;

      expect(harness.bus.calls).toEqual([{ runId: RUN_ID, afterSeq: 5 }]);
      expect(frameIds(client.text())).toEqual([6]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "starts from the beginning without Last-Event-ID",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(1, "run.cancelled")]);

      await open().ended;

      expect(harness.bus.calls).toEqual([{ runId: RUN_ID, afterSeq: 0 }]);
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ["not a number", "abc"],
    ["negative", "-1"],
    ["too long", "1234567890123456"],
  ])(
    "answers 400 bad_request for a Last-Event-ID that is %s",
    async (_name, header) => {
      harness = await startHarness();
      const client = open({ "last-event-id": header });

      const response = await client.response;
      await client.ended;

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(client.text()) as ErrorBody).toMatchObject({
        error: { code: "bad_request" },
      });
      expect(harness.bus.calls).toEqual([]);
      expect(harness.registry.size).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers 404 run_not_found for an unknown run and frees the slot",
    async () => {
      harness = await startHarness();
      harness.bus.result = { status: "unknown-run" };
      const client = open();

      const response = await client.response;
      await client.ended;

      expect(response.statusCode).toBe(404);
      expect(JSON.parse(client.text()) as ErrorBody).toMatchObject({
        error: { code: "run_not_found" },
      });
      expect(harness.registry.size).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers 410 replay_gap when the buffer no longer holds the events",
    async () => {
      harness = await startHarness();
      harness.bus.result = { status: "gap", firstAvailableSeq: 10 };
      const client = open({ "last-event-id": "2" });

      const response = await client.response;
      await client.ended;

      expect(response.statusCode).toBe(410);
      expect(JSON.parse(client.text()) as ErrorBody).toMatchObject({
        error: { code: "replay_gap" },
      });
      expect(harness.registry.size).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "maps an EventBusError from subscribe to a fixed 500 without leaking text",
    async () => {
      harness = await startHarness();
      harness.bus.result = () => {
        throw new EventBusError("bus_closed");
      };
      const client = open();

      const response = await client.response;
      await client.ended;

      expect(response.statusCode).toBe(500);
      expect(JSON.parse(client.text()) as ErrorBody).toMatchObject({
        error: { code: "internal_error", message: "Internal server error" },
      });
      expect(harness.registry.size).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "writes a heartbeat comment when the scheduler ticks",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed();
      const client = open();
      await waitUntil(() => harness?.scheduler.activeCount === 1);

      harness.scheduler.tick();

      await waitUntil(() => client.text().includes(": ping\n\n"));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends the stream when the bus closes it",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed();
      const client = open();
      await waitUntil(() => harness?.bus.subscriberCount === 1);

      harness.bus.close("bus-closed");
      await client.ended;

      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "cleans up when the client aborts",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed();
      const client = open();
      await waitUntil(() => harness?.bus.subscriberCount === 1 && harness.registry.size === 1);

      client.abort();

      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves no subscribers or slots after 200 connect and abort cycles",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(1, "run.started")]);

      for (let cycle = 0; cycle < 200; cycle += 1) {
        const client = open();
        await client.response;
        client.abort();
      }

      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "drops a slow consumer instead of buffering without bound",
    async () => {
      harness = await startHarness({ streamOptions: { maxPendingWriteBytes: 4_096 } });
      harness.bus.result = subscribed();
      const client = open();
      const response = await client.response;
      response.pause();
      await waitUntil(() => harness?.bus.subscriberCount === 1);

      const bigText = "x".repeat(65_536);
      for (let seq = 1; seq <= 300; seq += 1) {
        harness.bus.emit(makeDelta(seq, bigText));
      }

      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends the stream after the replay when the run already ended, even with an empty replay",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([], true);
      const client = open({ "last-event-id": "6" });

      const response = await client.response;
      await client.ended;

      expect(response.statusCode).toBe(200);
      expect(client.text()).toBe("retry: 3000\n\n");
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends the stream after a partial replay of an ended run",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(1, "run.started"), makeEvent(2)], true);
      const client = open();

      await client.ended;

      expect(frameIds(client.text())).toEqual([1, 2]);
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "delivers a replay far larger than the pending-write cap to a reading client",
    async () => {
      harness = await startHarness({ streamOptions: { maxPendingWriteBytes: 4_096 } });
      harness.bus.result = subscribed(bigReplay(true));
      const client = open();

      await client.ended;

      expect(frameIds(client.text())).toHaveLength(BIG_REPLAY_EVENTS + 1);
      expect(client.text()).toContain("event: run.completed");
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "aborts the connection when a live event skips a seq, and logs only the run and last id",
    async () => {
      const warnings: unknown[][] = [];
      const logger = {
        info: () => undefined,
        warn: (...args: unknown[]) => warnings.push(args),
      };
      harness = await startHarness({ streamOptions: { logger } });
      harness.bus.result = subscribed([makeEvent(1, "run.started")]);
      const client = open();
      await waitUntil(() => harness?.bus.subscriberCount === 1);

      harness.bus.emit(makeEvent(3));
      await client.ended;

      expect(frameIds(client.text())).toEqual([1]);
      expect(warnings).toEqual([[{ runId: RUN_ID, lastEventId: 1 }, expect.any(String)]]);
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "aborts the connection when the replay itself skips a seq, before writing any of it",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(1, "run.started"), makeEvent(3)]);
      const client = open();

      await client.ended;

      expect(frameIds(client.text())).toEqual([]);
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "expects the first event after Last-Event-ID to be the next seq",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(9, "run.cancelled")]);
      const client = open({ "last-event-id": "5" });

      await client.ended;

      expect(frameIds(client.text())).toEqual([]);
      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "releases the slot, subscriber and heartbeat of a client that left before the stream started",
    async () => {
      let entered = 0;
      let resumed = 0;
      harness = await startHarness({
        maxConnections: 32,
        beforeStream: async () => {
          entered += 1;
          await delay(150);
          resumed += 1;
        },
      });
      harness.bus.result = subscribed([makeEvent(1, "run.started")]);
      const clients = Array.from({ length: 40 }, () => open());
      await waitUntil(() => entered === 40);

      for (const client of clients) client.abort();
      await waitUntil(() => resumed === 40);

      await expectNoLeaks(harness);
      const legit = open();
      expect((await legit.response).statusCode).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps the slot until the socket closes, so non-reading clients cannot exceed the cap",
    async () => {
      harness = await startHarness({ maxConnections: 32 });
      harness.bus.result = subscribed(bigReplay(true, HUGE_REPLAY_EVENTS));
      const clients = Array.from({ length: 32 }, () => open(undefined, { read: false }));
      await Promise.all(clients.map((client) => client.response));
      await delay(200);

      expect(harness.registry.size).toBe(32);
      const overCap = open();
      const response = await overCap.response;
      await overCap.ended;
      expect(response.statusCode).toBe(503);
      expect(harness.registry.size).toBe(32);

      for (const client of clients) client.abort();
      await waitUntil(() => harness?.registry.size === 0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "drops a client that never reads on a quiet run after 4 blocked heartbeat ticks",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed(bigReplay(false, HUGE_REPLAY_EVENTS));
      const client = open(undefined, { read: false });
      await client.response;
      await waitUntil(() => harness?.scheduler.activeCount === 1);
      await delay(100);

      for (let tick = 0; tick < 3; tick += 1) harness.scheduler.tick();
      expect(harness.registry.size).toBe(1);
      harness.scheduler.tick();

      await expectNoLeaks(harness);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "does not drop a reading client however many heartbeat ticks pass",
    async () => {
      harness = await startHarness();
      harness.bus.result = subscribed([makeEvent(1, "run.started")]);
      const client = open();
      await waitUntil(() => harness?.scheduler.activeCount === 1);

      for (let tick = 0; tick < 12; tick += 1) {
        harness.scheduler.tick();
        await delay(5);
      }

      await waitUntil(() => client.text().split(": ping").length === 13);
      expect(harness.registry.size).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers 503 sse_capacity over the cap and frees the slot afterwards",
    async () => {
      harness = await startHarness({ maxConnections: 1 });
      harness.bus.result = subscribed();
      const first = open();
      await first.response;
      await waitUntil(() => harness?.registry.size === 1);

      const second = open();
      const response = await second.response;
      await second.ended;

      expect(response.statusCode).toBe(503);
      expect(JSON.parse(second.text()) as ErrorBody).toMatchObject({
        error: { code: "sse_capacity" },
      });

      first.abort();
      await waitUntil(() => harness?.registry.size === 0);
      const third = open();
      expect((await third.response).statusCode).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends open streams promptly when the app closes with registerSseShutdown",
    async () => {
      harness = await startHarness({ withShutdown: true });
      harness.bus.result = subscribed();
      const clientA = open();
      const clientB = open();
      await clientA.response;
      await clientB.response;
      await waitUntil(() => harness?.registry.size === 2);

      await harness.app.close();
      await Promise.all([clientA.ended, clientB.ended]);

      expect(harness.registry.size).toBe(0);
      expect(harness.bus.subscriberCount).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});
