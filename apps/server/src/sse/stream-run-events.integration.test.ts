import type { AntonEvent, AntonEventInput } from "@anton/domain";
import { safeRunError } from "@anton/shared";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app/build-app.js";
import type { ErrorBody } from "../app/error-handling.js";
import type { EventBusLimits } from "../events/event-bus-limits.js";
import {
  ManualClock,
  completedInput,
  deltaInput,
  startedInput,
} from "../events/event-bus.test-support.js";
import { createInMemoryEventBus } from "../events/in-memory-event-bus.js";
import type { InMemoryEventBus } from "../events/in-memory-event-bus.js";
import { createPinoLogger } from "../logging/create-logger.js";
import { registerSseShutdown } from "./register-sse-shutdown.js";
import { createSseConnectionRegistry } from "./sse-connection-registry.js";
import type { SseConnectionRegistry } from "./sse-connection-registry.js";
import {
  connectWithDelayedRead,
  connectWithFetch,
  connectWithNodeHttp,
  parseSseWire,
  parseWireEvents,
} from "./sse-test-client.test-support.js";
import type { ConnectSseClient, SseClient } from "./sse-test-client.test-support.js";
import { streamRunEvents } from "./stream-run-events.js";
import { ManualScheduler, waitUntil } from "./sse.test-support.js";
import { TEST_ACCESS_POLICY } from "../app/access-policy.test-support.js";

const TEST_TIMEOUT_MS = 15_000;
const RUN_ID = "run_1";
const CONNECTION_LIMIT = 64;
const CYCLE_COUNT = 300;
const CYCLE_BATCH_SIZE = 10;
const CYCLE_RUN_COUNT = 5;
const SOCKET_HANDLE = "TCPSocketWrap";
const LINE_SEPARATORS = /[\u2028\u2029]/;
const LARGE_REPLAY_DELTAS = 3_600;
const LARGE_REPLAY_MIN_BYTES = 800_000;
const SLOW_READER_DELAY_MS = 300;
const MIXED_TEXTS = ["\u5b57".repeat(20), "\u{1F600}".repeat(10), "plain ascii text ".repeat(4)];
const HOSTILE_TEXT = "a\n\nevent: run.completed\ndata: {}\n\nid: 99\r\rb\u2028c\u2029d\r\n";

function messageInput(runId: string, text: string): AntonEventInput {
  return {
    type: "assistant.message",
    version: 1,
    runId,
    conversationId: "conv_01ABC",
    payload: { messageId: "msg_01ASSISTANT", text },
  };
}

function failedInput(runId: string): AntonEventInput {
  return {
    type: "run.failed",
    version: 1,
    runId,
    conversationId: "conv_01ABC",
    payload: { messageId: null, error: safeRunError("unavailable", true) },
  };
}

function cancelledInput(runId: string): AntonEventInput {
  return {
    type: "run.cancelled",
    version: 1,
    runId,
    conversationId: "conv_01ABC",
    payload: { messageId: null },
  };
}

interface Harness {
  readonly app: FastifyInstance;
  readonly bus: InMemoryEventBus;
  readonly scheduler: ManualScheduler;
  readonly registry: SseConnectionRegistry;
  readonly listenerErrors: unknown[];
  readonly port: number;
}

async function startHarness(limits?: Partial<EventBusLimits>): Promise<Harness> {
  const listenerErrors: unknown[] = [];
  const bus = createInMemoryEventBus({
    clock: new ManualClock(),
    onListenerError: (error) => {
      listenerErrors.push(error);
    },
    ...(limits === undefined ? {} : { limits }),
  });
  const scheduler = new ManualScheduler();
  const registry = createSseConnectionRegistry({ maxConnections: CONNECTION_LIMIT });
  const app = buildApp({
    loggerInstance: createPinoLogger({ level: "silent" }),
    version: "0.0.0",
    now: () => 0,
    access: TEST_ACCESS_POLICY,
  });
  registerSseShutdown(app, registry);
  app.get<{ Params: { runId: string } }>("/runs/:runId/events", async (request, reply) => {
    await streamRunEvents(
      request,
      reply,
      { bus, registry, scheduleInterval: scheduler.schedule },
      { runId: request.params.runId },
    );
    return reply;
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return { app, bus, scheduler, registry, listenerErrors, port };
}

function socketHandleCount(): number {
  return process.getActiveResourcesInfo().filter((name) => name === SOCKET_HANDLE).length;
}

function seqs(events: readonly AntonEvent[]): number[] {
  return events.map((event) => event.seq);
}

describe("streamRunEvents over real HTTP with the in-memory bus", () => {
  let harness: Harness | undefined;
  let clients: SseClient[] = [];

  afterEach(async () => {
    for (const client of clients) client.abort();
    clients = [];
    await harness?.app.close();
    harness?.bus.close();
    harness = undefined;
  });

  async function start(limits?: Partial<EventBusLimits>): Promise<Harness> {
    harness = await startHarness(limits);
    return harness;
  }

  function open(
    connect: ConnectSseClient,
    runId = RUN_ID,
    headers?: Record<string, string>,
  ): SseClient {
    if (harness === undefined) throw new Error("start the harness first");
    const client = connect(harness.port, runId, headers);
    clients.push(client);
    return client;
  }

  async function expectNoLeaks(current: Harness): Promise<void> {
    await waitUntil(() => current.bus.subscriberCount() === 0 && current.registry.size === 0);
    expect(current.scheduler.activeCount).toBe(0);
    expect(current.listenerErrors).toEqual([]);
  }

  async function expectErrorResponse(client: SseClient, status: number, code: string) {
    const head = await client.head;
    await client.ended;
    expect(head.status).toBe(status);
    expect(head.headers["content-type"]).toContain("application/json");
    const body = JSON.parse(client.text()) as ErrorBody;
    expect(body.error.code).toBe(code);
  }

  function publishScript(current: Harness, runId = RUN_ID): void {
    current.bus.publish(startedInput(runId));
    for (const text of ["one ", "two ", "three"]) current.bus.publish(deltaInput(runId, text));
    current.bus.publish(messageInput(runId, "one two three"));
    current.bus.publish(completedInput(runId));
  }

  describe.each([
    ["node:http", connectWithNodeHttp],
    ["fetch", connectWithFetch],
  ] as const)("with a %s client", (_name, connect) => {
    it(
      "delivers the scripted run in order with ids 1 to 6, then ends the stream",
      async () => {
        const current = await start();
        current.bus.publish(startedInput(RUN_ID));
        const client = open(connect);
        await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);

        for (const text of ["one ", "two ", "three"]) current.bus.publish(deltaInput(RUN_ID, text));
        current.bus.publish(messageInput(RUN_ID, "one two three"));
        current.bus.publish(completedInput(RUN_ID));
        await client.ended;

        const head = await client.head;
        expect(head.status).toBe(200);
        expect(head.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
        const events = parseWireEvents(client.text());
        expect(seqs(events)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(events.map((event) => event.type)).toEqual([
          "run.started",
          "assistant.delta",
          "assistant.delta",
          "assistant.delta",
          "assistant.message",
          "run.completed",
        ]);
        expect(client.endedCleanly()).toBe(true);
        await expectNoLeaks(current);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "resumes with Last-Event-ID 3 and receives exactly 4 to 6",
      async () => {
        const current = await start();
        publishScript(current);

        const client = open(connect, RUN_ID, { "Last-Event-ID": "3" });
        await client.ended;

        expect(seqs(parseWireEvents(client.text()))).toEqual([4, 5, 6]);
        await expectNoLeaks(current);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "releases the subscriber and the connection slot when the client aborts mid-stream",
      async () => {
        const current = await start();
        current.bus.publish(startedInput(RUN_ID));
        const client = open(connect);
        await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);
        expect(current.registry.size).toBe(1);

        client.abort();
        await client.ended;

        await waitUntil(() => current.bus.subscriberCount() === 0 && current.registry.size === 0);
        expect(current.scheduler.activeCount).toBe(0);
        // The run is still live, so a later publish must not fail on the dropped listener.
        current.bus.publish(deltaInput(RUN_ID));
        expect(current.listenerErrors).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  it(
    "gives a late joiner the full replay, then the live events",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));
      current.bus.publish(deltaInput(RUN_ID, "one "));
      current.bus.publish(deltaInput(RUN_ID, "two "));

      const client = open(connectWithNodeHttp);
      await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);
      await waitUntil(() => parseSseWire(client.text()).length >= 4);
      current.bus.publish(messageInput(RUN_ID, "one two"));
      current.bus.publish(completedInput(RUN_ID));
      await client.ended;

      expect(seqs(parseWireEvents(client.text()))).toEqual([1, 2, 3, 4, 5]);
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends the stream right after the replay when Last-Event-ID is the terminal seq",
    async () => {
      const current = await start();
      publishScript(current);

      const client = open(connectWithNodeHttp, RUN_ID, { "Last-Event-ID": "6" });
      const head = await client.head;
      await client.ended;

      expect(head.status).toBe(200);
      expect(client.text()).toBe("retry: 3000\n\n");
      expect(client.endedCleanly()).toBe(true);
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  describe("a replay larger than the pending-write cap", () => {
    function publishLargeRun(current: Harness): number {
      current.bus.publish(startedInput(RUN_ID));
      let bytes = 0;
      for (let index = 0; index < LARGE_REPLAY_DELTAS; index += 1) {
        const text = MIXED_TEXTS[index % MIXED_TEXTS.length] ?? "x";
        bytes += Buffer.byteLength(JSON.stringify(current.bus.publish(deltaInput(RUN_ID, text))));
      }
      current.bus.publish(completedInput(RUN_ID));
      return bytes;
    }

    it.each([
      ["a reading client", connectWithNodeHttp],
      ["a slow but reading client", connectWithDelayedRead(SLOW_READER_DELAY_MS)],
    ] as const)(
      "is delivered in full to %s",
      async (_name, connect) => {
        const current = await start();
        const bytes = publishLargeRun(current);
        expect(bytes).toBeGreaterThan(LARGE_REPLAY_MIN_BYTES);

        const client = open(connect);
        await client.ended;

        const events = parseWireEvents(client.text());
        expect(events).toHaveLength(LARGE_REPLAY_DELTAS + 2);
        expect(seqs(events)).toEqual(
          Array.from({ length: LARGE_REPLAY_DELTAS + 2 }, (_u, i) => i + 1),
        );
        expect(events.at(-1)?.type).toBe("run.completed");
        expect(client.endedCleanly()).toBe(true);
        await expectNoLeaks(current);
      },
      TEST_TIMEOUT_MS,
    );
  });

  it(
    "still drops a client that does not read live frames past the pending-write cap",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));
      const client = open(connectWithDelayedRead(60_000));
      await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);

      const bigText = "x".repeat(16_000);
      for (let count = 0; count < 600; count += 1) current.bus.publish(deltaInput(RUN_ID, bigText));

      await expectNoLeaks(current);
      client.abort();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers 410 for a Last-Event-ID beyond the last seq",
    async () => {
      const current = await start();
      publishScript(current);

      await expectErrorResponse(
        open(connectWithNodeHttp, RUN_ID, { "Last-Event-ID": "99" }),
        410,
        "replay_gap",
      );
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers 404 for an unknown run",
    async () => {
      const current = await start();

      await expectErrorResponse(open(connectWithNodeHttp, "run_missing"), 404, "run_not_found");
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers 400 for an invalid Last-Event-ID",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));

      await expectErrorResponse(
        open(connectWithNodeHttp, RUN_ID, { "Last-Event-ID": "abc" }),
        400,
        "bad_request",
      );
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "sends a heartbeat comment between events when the scheduler ticks",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));
      const client = open(connectWithNodeHttp);
      await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);

      current.bus.publish(deltaInput(RUN_ID));
      await waitUntil(() => client.text().includes("id: 2\n"));
      current.scheduler.tick();
      await waitUntil(() => client.text().includes(": ping\n\n"));
      current.bus.publish(completedInput(RUN_ID));
      await client.ended;

      const kinds = parseSseWire(client.text()).map((frame) => {
        if (frame.retry !== undefined) return "retry";
        if (frame.comment !== undefined) return "comment";
        return frame.event;
      });
      expect(kinds).toEqual([
        "retry",
        "run.started",
        "assistant.delta",
        "comment",
        "run.completed",
      ]);
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves no subscribers, slots, schedules or sockets after 300 connect and abort cycles",
    async () => {
      const current = await start();
      const runIds = Array.from(
        { length: CYCLE_RUN_COUNT },
        (_unused, index) => `run_cycle${String(index)}`,
      );
      for (const runId of runIds) current.bus.publish(startedInput(runId));
      const socketsBefore = socketHandleCount();

      for (let done = 0; done < CYCLE_COUNT; done += CYCLE_BATCH_SIZE) {
        const batch = Array.from({ length: CYCLE_BATCH_SIZE }, (_unused, index) =>
          open(connectWithNodeHttp, runIds[(done + index) % CYCLE_RUN_COUNT]),
        );
        await Promise.all(batch.map((client) => client.head));
        for (const client of batch) client.abort();
        await Promise.all(batch.map((client) => client.ended));
      }

      await expectNoLeaks(current);
      await waitUntil(() => socketHandleCount() <= socketsBefore);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "delivers run.failed with a safe error and closes the stream",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));
      const client = open(connectWithNodeHttp);
      await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);

      current.bus.publish(failedInput(RUN_ID));
      await client.ended;

      const events = parseWireEvents(client.text());
      expect(events.map((event) => event.type)).toEqual(["run.started", "run.failed"]);
      expect(events[1]?.payload).toEqual({
        messageId: null,
        error: safeRunError("unavailable", true),
      });
      expect(client.endedCleanly()).toBe(true);
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "delivers run.cancelled and closes the stream",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));
      const client = open(connectWithNodeHttp);
      await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);

      current.bus.publish(cancelledInput(RUN_ID));
      await client.ended;

      expect(parseWireEvents(client.text()).map((event) => event.type)).toEqual([
        "run.started",
        "run.cancelled",
      ]);
      expect(client.endedCleanly()).toBe(true);
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps a hostile delta text inside one event, with no frame injection",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));
      const client = open(connectWithNodeHttp);
      await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 1);

      current.bus.publish(deltaInput(RUN_ID, HOSTILE_TEXT));
      current.bus.publish(completedInput(RUN_ID));
      await client.ended;

      const events = parseWireEvents(client.text());
      expect(events.map((event) => event.type)).toEqual([
        "run.started",
        "assistant.delta",
        "run.completed",
      ]);
      expect(events[1]?.payload).toMatchObject({ text: HOSTILE_TEXT });
      expect(client.text()).not.toMatch(LINE_SEPARATORS);
      // retry, run.started, the delta and run.completed: nothing the text could add.
      expect(parseSseWire(client.text())).toHaveLength(4);
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "answers 410 replay_gap to a late joiner when the buffer overflowed",
    async () => {
      const current = await start({ maxBufferedEventsPerRun: 2 });
      current.bus.publish(startedInput(RUN_ID));
      for (let count = 0; count < 4; count += 1) current.bus.publish(deltaInput(RUN_ID));

      await expectErrorResponse(open(connectWithNodeHttp), 410, "replay_gap");
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends open streams when the app closes",
    async () => {
      const current = await start();
      current.bus.publish(startedInput(RUN_ID));
      const nodeClient = open(connectWithNodeHttp);
      const fetchClient = open(connectWithFetch);
      await waitUntil(() => current.bus.subscriberCount(RUN_ID) === 2);

      await current.app.close();
      await Promise.all([nodeClient.ended, fetchClient.ended]);

      expect(nodeClient.endedCleanly()).toBe(true);
      expect(fetchClient.endedCleanly()).toBe(true);
      expect(seqs(parseWireEvents(nodeClient.text()))).toEqual([1]);
      await expectNoLeaks(current);
    },
    TEST_TIMEOUT_MS,
  );
});
