import type { AntonEvent } from "@anton/shared";
import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  ReplayGapError,
  StreamAbandonedError,
  StreamProtocolError,
  UnexpectedResponseError,
} from "../errors.js";
import { InvalidArgumentError } from "../http/invalid-argument-error.js";
import type { ReconnectInfo, StreamOptions } from "../types.js";
import {
  RUN_ID,
  completedEvent,
  createDeps,
  createFakeClock,
  createScriptedBody,
  createScriptedFetch,
  deltaEvent,
  errorBody,
  frame,
  startedEvent,
  streamReply,
  waitUntil,
} from "./fixtures.js";
import type { Reply, ScriptedBody } from "./fixtures.js";
import { streamRunEvents } from "./index.js";

const IDLE_MS = 45_000;
// With random() = 0.5 the n-th consecutive failure waits 0.5 * min(15 s, 500 ms * 2^(n-1)).
const HALF = 0.5;

function bodyWith(...chunks: string[]): ScriptedBody {
  const body = createScriptedBody();
  chunks.forEach((chunk) => {
    body.push(chunk);
  });
  return body;
}

function finishedBody(...chunks: string[]): ScriptedBody {
  const body = bodyWith(...chunks);
  body.close();
  return body;
}

function setup(replies: readonly Reply[], random: () => number = () => HALF) {
  const clock = createFakeClock();
  const scripted = createScriptedFetch(replies);
  const deps = createDeps(scripted, clock, random);
  const start = (options?: StreamOptions) => streamRunEvents(deps, RUN_ID, options);
  return { clock, scripted, start };
}

async function collect(stream: AsyncGenerator<AntonEvent, void, void>): Promise<AntonEvent[]> {
  const events: AntonEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

async function collectInto(
  stream: AsyncGenerator<AntonEvent, void, void>,
  events: AntonEvent[],
): Promise<void> {
  for await (const event of stream) {
    events.push(event);
  }
}

const seqs = (events: readonly AntonEvent[]): number[] => events.map((event) => event.seq);

describe("streamRunEvents: delivery", () => {
  it("yields events in order and stops after the terminal event", async () => {
    const body = bodyWith(
      frame(startedEvent(1)),
      frame(deltaEvent(2)),
      frame(completedEvent(3)),
      frame(deltaEvent(4)),
    );
    const { clock, scripted, start } = setup([streamReply(body)]);

    const events = await collect(start());

    expect(seqs(events)).toEqual([1, 2, 3]);
    expect(scripted.requests).toHaveLength(1);
    expect(body.cancelled()).toBe(true);
    expect(scripted.requests[0]?.signal.aborted).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  it("requests the run's event URL with the SSE accept header and no Last-Event-ID", async () => {
    const { scripted, start } = setup([streamReply(finishedBody(frame(completedEvent(1))))]);

    await collect(start());

    const request = scripted.requests[0];
    expect(request?.url).toBe(`http://anton.test/api/v1/runs/${RUN_ID}/events`);
    expect(request?.headers.get("accept")).toBe("text/event-stream");
    expect(request?.headers.has("last-event-id")).toBe(false);
  });

  it("resumes with Last-Event-ID when afterSeq is set, and skips older events", async () => {
    const body = finishedBody(frame(deltaEvent(2)), frame(deltaEvent(3)), frame(completedEvent(4)));
    const { scripted, start } = setup([streamReply(body)]);

    const events = await collect(start({ afterSeq: 2 }));

    expect(scripted.requests[0]?.headers.get("last-event-id")).toBe("2");
    expect(seqs(events)).toEqual([3, 4]);
  });

  it("ignores heartbeat comments and a retry-only frame", async () => {
    const body = finishedBody("retry: 3000\n\n", ": ping\n\n", frame(completedEvent(1)));
    const { start } = setup([streamReply(body)]);

    expect(seqs(await collect(start()))).toEqual([1]);
  });

  it("decodes a multi-byte character that is split across chunks", async () => {
    const bytes = new TextEncoder().encode(frame(deltaEvent(1, "héllo 😀 мир")));
    const emojiStart = bytes.indexOf(0xf0);
    const body = createScriptedBody();
    body.push(bytes.slice(0, emojiStart + 2));
    body.push(bytes.slice(emojiStart + 2));
    body.push(frame(completedEvent(2)));
    body.close();
    const { start } = setup([streamReply(body)]);

    const events = await collect(start());

    const first = events[0];
    expect(first?.type === "assistant.delta" && first.payload.text).toBe("héllo 😀 мир");
  });

  it("skips unknown event types and unsupported versions without breaking the sequence", async () => {
    // Skipped events still own a seq: the real event after them is not a gap.
    const unknown = JSON.stringify({ ...deltaEvent(2), type: "tool.call" });
    const newer = JSON.stringify({ ...deltaEvent(4), version: 2 });
    const body = finishedBody(
      frame(startedEvent(1)),
      `id: 2\nevent: tool.call\ndata: ${unknown}\n\n`,
      frame(deltaEvent(3)),
      `id: 4\nevent: assistant.delta\ndata: ${newer}\n\n`,
      frame(completedEvent(5)),
    );
    const { scripted, start } = setup([streamReply(body)]);

    expect(seqs(await collect(start()))).toEqual([1, 3, 5]);
    expect(scripted.requests).toHaveLength(1);
  });

  it("skips an approval event whose payload does not validate instead of ending the stream", async () => {
    // A hostile or oversized summary must never hide the real end of the run.
    const broken = JSON.stringify({
      type: "approval.required",
      version: 1,
      runId: "run_1",
      conversationId: "conv_1",
      seq: 2,
      timestamp: "2026-01-02T03:04:05.678Z",
      payload: { approvalId: "apr_1", summary: "bad\u202Etext" },
    });
    const body = finishedBody(
      frame(startedEvent(1)),
      `id: 2\nevent: approval.required\ndata: ${broken}\n\n`,
      frame(completedEvent(3)),
    );
    const { start } = setup([streamReply(body)]);

    expect(seqs(await collect(start()))).toEqual([1, 3]);
  });

  it("takes the seq of a skipped event from its frame id when the data has none", async () => {
    const unknown = JSON.stringify({ type: "tool.call", version: 1 });
    const body = finishedBody(
      frame(startedEvent(1)),
      `id: 2\nevent: tool.call\ndata: ${unknown}\n\n`,
      frame(completedEvent(3)),
    );
    const { scripted, start } = setup([streamReply(body)]);

    expect(seqs(await collect(start()))).toEqual([1, 3]);
    expect(scripted.requests).toHaveLength(1);
  });
});

describe("streamRunEvents: protocol violations", () => {
  const SECRET = "SECRET_PAYLOAD_TEXT";

  it.each([
    ["invalid JSON", `data: {${SECRET}\n\n`],
    [
      "a malformed event",
      `data: ${JSON.stringify({ ...deltaEvent(1), payload: { text: SECRET } })}\n\n`,
    ],
    ["a non-object", `data: "${SECRET}"\n\n`],
  ])("rejects %s with a fixed message that does not echo the data", async (_name, text) => {
    const { clock, start } = setup([streamReply(finishedBody(text))]);

    const failure = await collect(start()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StreamProtocolError);
    expect((failure as Error).message).not.toContain(SECRET);
    expect(clock.pending()).toBe(0);
  });

  it("rejects a frame over the size limit", async () => {
    const huge = `data: ${"x".repeat(2 * 1024 * 1024)}\n\n`;
    const { start } = setup([streamReply(finishedBody(huge))]);

    await expect(collect(start())).rejects.toBeInstanceOf(StreamProtocolError);
  });

  it("rejects an event that belongs to another run with a fixed message", async () => {
    const foreign = { ...deltaEvent(1), runId: "run_SECRETOTHER" };
    const { start } = setup([streamReply(finishedBody(frame(foreign)))]);

    const failure = await collect(start()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StreamProtocolError);
    expect((failure as Error).message).not.toContain("SECRET");
  });

  it("rejects a success answer that is not an event stream", async () => {
    const body = finishedBody(frame(completedEvent(1)));
    const { start } = setup([streamReply(body, "application/json")]);

    await expect(collect(start())).rejects.toBeInstanceOf(StreamProtocolError);
    expect(body.cancelled()).toBe(true);
  });

  it("rejects a success answer without a body", async () => {
    const clock = createFakeClock();
    const fetch = (): Promise<Response> =>
      Promise.resolve(
        new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
      );
    const deps = { ...createDeps(createScriptedFetch([]), clock), fetch };

    await expect(collect(streamRunEvents(deps, RUN_ID))).rejects.toBeInstanceOf(
      StreamProtocolError,
    );
  });

  it("rejects an invalid run id before any fetch, on the first next()", async () => {
    const scripted = createScriptedFetch([]);
    const stream = streamRunEvents(createDeps(scripted, createFakeClock()), "../etc/passwd");

    await expect(stream.next()).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(scripted.requests).toHaveLength(0);
  });

  it.each([-1, 1.5, Number.NaN, 1_000_000_000_000_000])(
    "rejects afterSeq %s before any fetch",
    async (afterSeq) => {
      const { scripted, start } = setup([]);

      await expect(start({ afterSeq }).next()).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(scripted.requests).toHaveLength(0);
    },
  );
});

describe("streamRunEvents: HTTP failures before the stream", () => {
  it("throws ReplayGapError for 410 without retrying", async () => {
    const reply: Reply = { kind: "error", status: 410, body: errorBody("replay_gap") };
    const { clock, scripted, start } = setup([reply]);

    await expect(collect(start({ afterSeq: 5 }))).rejects.toBeInstanceOf(ReplayGapError);
    expect(scripted.requests).toHaveLength(1);
    expect(clock.pending()).toBe(0);
  });

  it.each([
    [404, "run_not_found"],
    [400, "bad_request"],
    [403, "forbidden"],
    [500, "internal_error"],
    [503, "model_unavailable"],
  ])("throws ApiError for %s %s without retrying", async (status, code) => {
    const { clock, scripted, start } = setup([{ kind: "error", status, body: errorBody(code) }]);

    const failure = await collect(start()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe(code);
    expect(scripted.requests).toHaveLength(1);
    expect(clock.pending()).toBe(0);
  });

  it.each([500, 404, 400])(
    "throws UnexpectedResponseError for a %s without the envelope, without retrying",
    async (status) => {
      const { scripted, start } = setup([{ kind: "error", status, body: "<html>oops" }]);

      await expect(collect(start())).rejects.toBeInstanceOf(UnexpectedResponseError);
      expect(scripted.requests).toHaveLength(1);
    },
  );
  it("retries 503 sse_capacity after a backoff", async () => {
    const full: Reply = { kind: "error", status: 503, body: errorBody("sse_capacity") };
    const { clock, scripted, start } = setup([
      full,
      streamReply(finishedBody(frame(completedEvent(1)))),
    ]);
    const done = collect(start());

    await clock.fireWhenSet(250);

    expect(seqs(await done)).toEqual([1]);
    expect(scripted.requests).toHaveLength(2);
    expect(clock.pending()).toBe(0);
  });
});

describe("streamRunEvents: temporary HTTP failures", () => {
  it.each<[string, Reply]>([
    ["502 without the envelope", { kind: "error", status: 502, body: "<html>bad gateway" }],
    ["503 without the envelope", { kind: "error", status: 503, body: "" }],
    ["504 without the envelope", { kind: "error", status: 504, body: "<html>timeout" }],
    ["503 shutting_down", { kind: "error", status: 503, body: errorBody("shutting_down") }],
  ])("retries %s after a backoff", async (_name, failure) => {
    const { clock, scripted, start } = setup([
      failure,
      streamReply(finishedBody(frame(completedEvent(1)))),
    ]);
    const done = collect(start());

    await clock.fireWhenSet(250);

    expect(seqs(await done)).toEqual([1]);
    expect(scripted.requests).toHaveLength(2);
    expect(clock.pending()).toBe(0);
  });

  it("continues with Last-Event-ID after the backend restarted mid-stream", async () => {
    const { clock, scripted, start } = setup([
      streamReply(finishedBody(frame(startedEvent(1)), frame(deltaEvent(2)))),
      { kind: "error", status: 502, body: "<html>bad gateway" },
      streamReply(finishedBody(frame(deltaEvent(3)), frame(completedEvent(4)))),
    ]);
    const done = collect(start());

    await clock.fireWhenSet(250);
    await clock.fireWhenSet(500);

    expect(seqs(await done)).toEqual([1, 2, 3, 4]);
    expect(scripted.requests.map((request) => request.headers.get("last-event-id"))).toEqual([
      null,
      "2",
      "2",
    ]);
  });

  it("gives up with StreamAbandonedError when the backend stays down", async () => {
    const down: Reply = { kind: "error", status: 502, body: "<html>bad gateway" };
    const { clock, scripted, start } = setup(Array.from({ length: 8 }, () => down));
    const done = collect(start()).catch((error: unknown) => error);

    for (let wait = 0; wait < 7; wait += 1) {
      await clock.fireWhenSet(Math.min(15_000, 500 * 2 ** wait) * HALF);
    }

    expect(await done).toBeInstanceOf(StreamAbandonedError);
    expect(scripted.requests).toHaveLength(8);
  });
});

describe("streamRunEvents: reconnect", () => {
  it("reconnects after a drop with Last-Event-ID and drops replayed duplicates", async () => {
    const first = finishedBody(frame(startedEvent(1)), frame(deltaEvent(2)));
    const second = finishedBody(
      frame(deltaEvent(2)),
      frame(deltaEvent(3)),
      frame(completedEvent(4)),
    );
    const { clock, scripted, start } = setup([streamReply(first), streamReply(second)]);
    const done = collect(start());

    await clock.fireWhenSet(250);

    expect(seqs(await done)).toEqual([1, 2, 3, 4]);
    expect(scripted.requests[1]?.headers.get("last-event-id")).toBe("2");
    expect(clock.pending()).toBe(0);
  });

  it("reconnects after a network failure and reports each wait through onReconnect", async () => {
    const infos: ReconnectInfo[] = [];
    const { clock, scripted, start } = setup([
      { kind: "throw", error: new TypeError("fetch failed") },
      { kind: "throw", error: new TypeError("fetch failed") },
      streamReply(finishedBody(frame(completedEvent(1)))),
    ]);
    const done = collect(
      start({
        onReconnect: (info) => {
          infos.push(info);
        },
      }),
    );

    await clock.fireWhenSet(250);
    await clock.fireWhenSet(500);

    expect(seqs(await done)).toEqual([1]);
    expect(infos).toEqual([
      { attempt: 1, delayMs: 250, lastSeq: 0 },
      { attempt: 2, delayMs: 500, lastSeq: 0 },
    ]);
    expect(scripted.requests).toHaveLength(3);
  });

  it("follows the full-jitter schedule with a seeded random", async () => {
    const jitter = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
    let draw = 0;
    const throws: Reply[] = Array.from({ length: 7 }, () => ({
      kind: "throw",
      error: new TypeError("fetch failed"),
    }));
    const { clock, start } = setup(
      [...throws, streamReply(finishedBody(frame(completedEvent(1))))],
      () => jitter[draw++] ?? 0,
    );
    const done = collect(start());
    // ceiling per failure: 500, 1000, 2000, 4000, 8000, 15000 (capped), 15000
    const expected = [50, 200, 600, 1600, 4000, 9000, 10500];

    for (const delayMs of expected) {
      await clock.fireWhenSet(delayMs);
    }

    expect(seqs(await done)).toEqual([1]);
    expect(clock.delays.filter((delay) => delay !== IDLE_MS)).toEqual(expected);
  });

  it("uses the server retry value as the new base", async () => {
    const first = finishedBody("retry: 2000\n\n", frame(startedEvent(1)));
    const { clock, start } = setup([
      streamReply(first),
      streamReply(finishedBody(frame(completedEvent(2)))),
    ]);
    const done = collect(start());

    await clock.fireWhenSet(1000);

    expect(seqs(await done)).toEqual([1, 2]);
  });

  it("clamps a tiny server retry value to 250 ms", async () => {
    const first = finishedBody("retry: 1\n\n", frame(startedEvent(1)));
    const { clock, start } = setup([
      streamReply(first),
      streamReply(finishedBody(frame(completedEvent(2)))),
    ]);
    const done = collect(start());

    await clock.fireWhenSet(125);

    expect(seqs(await done)).toEqual([1, 2]);
  });

  it("gives up with StreamAbandonedError on the eighth consecutive failure", async () => {
    const cause = new TypeError("fetch failed");
    const replies: Reply[] = Array.from({ length: 8 }, () => ({ kind: "throw", error: cause }));
    const { clock, scripted, start } = setup(replies);
    const done = collect(start()).catch((error: unknown) => error);

    for (let wait = 0; wait < 7; wait += 1) {
      await clock.fireWhenSet(Math.min(15_000, 500 * 2 ** wait) * HALF);
    }

    expect(await done).toBeInstanceOf(StreamAbandonedError);
    expect(scripted.requests).toHaveLength(8);
    expect(clock.pending()).toBe(0);
  });

  it("resets the failure counter whenever an event is delivered", async () => {
    const failures = (count: number): Reply[] =>
      Array.from({ length: count }, () => ({ kind: "throw", error: new TypeError("down") }));
    const { clock, scripted, start } = setup([
      ...failures(7),
      streamReply(finishedBody(frame(startedEvent(1)))),
      ...failures(6),
      streamReply(finishedBody(frame(completedEvent(2)))),
    ]);
    const done = collect(start());

    // 7 failures, then a drop after event 1 (failure 1 again), then 6 more: 14 waits in total.
    const waits = [
      ...[0, 1, 2, 3, 4, 5, 6].map((failure) => Math.min(15_000, 500 * 2 ** failure) * HALF),
      250,
      ...[1, 2, 3, 4, 5, 6].map((failure) => Math.min(15_000, 500 * 2 ** failure) * HALF),
    ];
    for (const delayMs of waits) {
      await clock.fireWhenSet(delayMs);
    }

    expect(seqs(await done)).toEqual([1, 2]);
    expect(scripted.requests).toHaveLength(15);
  });

  it("reconnects when the connection goes idle for 45 s", async () => {
    const stalled = createScriptedBody();
    stalled.push(frame(startedEvent(1)));
    const { clock, scripted, start } = setup([
      streamReply(stalled),
      streamReply(finishedBody(frame(completedEvent(2)))),
    ]);
    const received: AntonEvent[] = [];
    const done = collectInto(start(), received);

    // The idle timer is armed before the first read: fire it only once event 1 arrived.
    await waitUntil(() => received.length === 1, "the first event");
    await clock.fireWhenSet(IDLE_MS);
    await clock.fireWhenSet(250);

    await done;
    expect(seqs(received)).toEqual([1, 2]);
    expect(stalled.cancelled()).toBe(true);
    expect(scripted.requests[0]?.signal.aborted).toBe(true);
    expect(scripted.requests[1]?.headers.get("last-event-id")).toBe("1");
  });

  it("restarts the idle countdown on every chunk, heartbeats included", async () => {
    const body = createScriptedBody();
    const { clock, start } = setup([streamReply(body)]);
    const done = collect(start());

    const idleTimersSet = (): number => clock.delays.filter((delay) => delay === IDLE_MS).length;
    // One timer before the fetch, one while waiting for the first chunk, one more per chunk.
    await waitUntil(() => idleTimersSet() >= 2, "the first read");
    body.push(": ping\n\n");
    await waitUntil(() => idleTimersSet() >= 3, "the read after the first heartbeat");
    body.push(": ping\n\n");
    await waitUntil(() => idleTimersSet() >= 4, "the read after the second heartbeat");
    expect(clock.pending()).toBe(1);
    body.push(frame(completedEvent(1)));

    expect(seqs(await done)).toEqual([1]);
    expect(clock.pending()).toBe(0);
  });

  it("treats a server that accepts the connection and says nothing as idle", async () => {
    const { clock, scripted, start } = setup([
      { kind: "hang" },
      streamReply(finishedBody(frame(completedEvent(1)))),
    ]);
    const done = collect(start());

    await clock.fireWhenSet(IDLE_MS);
    await clock.fireWhenSet(250);

    expect(seqs(await done)).toEqual([1]);
    expect(scripted.requests).toHaveLength(2);
  });

  it("lets an error thrown by onReconnect propagate", async () => {
    const { clock, start } = setup([{ kind: "throw", error: new TypeError("down") }]);
    const boom = new Error("caller bug");
    const done = collect(
      start({
        onReconnect: () => {
          throw boom;
        },
      }),
    ).catch((error: unknown) => error);

    expect(await done).toBe(boom);
    expect(clock.pending()).toBe(0);
  });
});

describe("streamRunEvents: resuming a finished run", () => {
  // Documented behaviour (StreamOptions.afterSeq): the server answers 200 and closes at once,
  // which is a drop to the client. Callers resume from the last seq they got, never a terminal.
  it("gives up with StreamAbandonedError when afterSeq is at the terminal seq", async () => {
    const empty = (): Reply => streamReply(finishedBody());
    const { clock, scripted, start } = setup(Array.from({ length: 8 }, empty));
    const done = collect(start({ afterSeq: 5 })).catch((error: unknown) => error);

    for (let wait = 0; wait < 7; wait += 1) {
      await clock.fireWhenSet(Math.min(15_000, 500 * 2 ** wait) * HALF);
    }

    expect(await done).toBeInstanceOf(StreamAbandonedError);
    expect(scripted.requests).toHaveLength(8);
    expect(scripted.requests.every((request) => request.headers.get("last-event-id") === "5")).toBe(
      true,
    );
  });
});

describe("streamRunEvents: sequence gaps", () => {
  it("reconnects once on a gap and continues with the replayed events", async () => {
    const gappy = createScriptedBody();
    gappy.push(frame(startedEvent(1)));
    gappy.push(frame(deltaEvent(3)));
    const replay = finishedBody(
      frame(deltaEvent(2)),
      frame(deltaEvent(3)),
      frame(completedEvent(4)),
    );
    const { clock, scripted, start } = setup([streamReply(gappy), streamReply(replay)]);

    const events = await collect(start());

    expect(seqs(events)).toEqual([1, 2, 3, 4]);
    expect(scripted.requests[1]?.headers.get("last-event-id")).toBe("1");
    expect(gappy.cancelled()).toBe(true);
    // A gap reconnect is immediate: no backoff timer was ever set.
    expect(clock.delays.filter((delay) => delay !== IDLE_MS)).toEqual([]);
  });

  it("throws StreamProtocolError when the stream still jumps after the reconnect", async () => {
    const jumpy = (): ScriptedBody => finishedBody(frame(startedEvent(1)), frame(deltaEvent(3)));
    const second = finishedBody(frame(deltaEvent(3)));
    const { scripted, start } = setup([streamReply(jumpy()), streamReply(second)]);

    await expect(collect(start())).rejects.toBeInstanceOf(StreamProtocolError);
    expect(scripted.requests).toHaveLength(2);
  });

  it("surfaces ReplayGapError when the server answers the gap reconnect with 410", async () => {
    const gappy = finishedBody(frame(startedEvent(1)), frame(deltaEvent(5)));
    const { clock, scripted, start } = setup([
      streamReply(gappy),
      { kind: "error", status: 410, body: errorBody("replay_gap") },
    ]);

    await expect(collect(start())).rejects.toBeInstanceOf(ReplayGapError);
    expect(scripted.requests).toHaveLength(2);
    expect(clock.pending()).toBe(0);
  });

  it("allows a later, separate gap once progress was made", async () => {
    const { start, scripted } = setup([
      streamReply(finishedBody(frame(startedEvent(1)), frame(deltaEvent(3)))),
      streamReply(finishedBody(frame(deltaEvent(2)), frame(deltaEvent(4)))),
      streamReply(
        finishedBody(frame(deltaEvent(3)), frame(deltaEvent(4)), frame(completedEvent(5))),
      ),
    ]);

    expect(seqs(await collect(start()))).toEqual([1, 2, 3, 4, 5]);
    expect(scripted.requests).toHaveLength(3);
  });
});

describe("streamRunEvents: abort and cleanup", () => {
  it("rejects with the abort reason before any fetch when already aborted", async () => {
    const { scripted, start } = setup([]);
    const controller = new AbortController();
    controller.abort();

    await expect(start({ signal: controller.signal }).next()).rejects.toBe(
      controller.signal.reason,
    );
    expect(scripted.requests).toHaveLength(0);
  });

  it("rejects with the original abort reason during connect", async () => {
    const { clock, scripted, start } = setup([{ kind: "hang" }]);
    const controller = new AbortController();
    const reason = new Error("user left");
    const done = collect(start({ signal: controller.signal })).catch((error: unknown) => error);

    await waitUntil(() => scripted.requests.length === 1, "the connection attempt");
    controller.abort(reason);

    expect(await done).toBe(reason);
    expect(scripted.requests[0]?.signal.aborted).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  it("rejects with the abort reason mid-stream and cancels the body", async () => {
    const body = createScriptedBody();
    body.push(frame(startedEvent(1)));
    const { clock, start } = setup([streamReply(body)]);
    const controller = new AbortController();
    const received: number[] = [];
    const done = (async () => {
      for await (const event of start({ signal: controller.signal })) {
        received.push(event.seq);
      }
    })().catch((error: unknown) => error);

    await waitUntil(() => received.length === 1, "the first event");
    controller.abort();

    const failure = await done;
    expect(failure).toBe(controller.signal.reason);
    expect(received).toEqual([1]);
    expect(body.cancelled()).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  it("rejects with the abort reason during the backoff wait and clears its timer", async () => {
    const { clock, scripted, start } = setup([{ kind: "throw", error: new TypeError("down") }]);
    const controller = new AbortController();
    const done = collect(start({ signal: controller.signal })).catch((error: unknown) => error);

    await waitUntil(() => clock.delays.includes(250), "the backoff timer");
    expect(clock.pending()).toBe(1);
    controller.abort();

    expect(await done).toBe(controller.signal.reason);
    expect(clock.pending()).toBe(0);
    expect(scripted.requests).toHaveLength(1);
  });

  it("cleans up when the consumer breaks out of the loop", async () => {
    const body = createScriptedBody();
    body.push(frame(startedEvent(1)));
    body.push(frame(deltaEvent(2)));
    const { clock, scripted, start } = setup([streamReply(body)]);

    for await (const event of start()) {
      expect(event.seq).toBe(1);
      break;
    }

    expect(body.cancelled()).toBe(true);
    expect(scripted.requests[0]?.signal.aborted).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  it("cleans up when the consumer calls return() while waiting between events", async () => {
    const body = createScriptedBody();
    body.push(frame(startedEvent(1)));
    const { clock, start } = setup([streamReply(body)]);
    const stream = start();

    await stream.next();
    await stream.return();

    expect(body.cancelled()).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  it("removes every abort listener it adds to the caller's signal", async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const { clock, start } = setup([
      streamReply(finishedBody(frame(startedEvent(1)))),
      streamReply(finishedBody(frame(completedEvent(2)))),
    ]);
    const done = collect(start({ signal: controller.signal }));

    await clock.fireWhenSet(250);
    await done;

    const abortAdded = add.mock.calls.filter(([type]) => type === "abort");
    const abortRemoved = remove.mock.calls.filter(([type]) => type === "abort");
    // Two connections and one backoff wait: each listener is removed again, by identity.
    expect(abortAdded.length).toBeGreaterThanOrEqual(3);
    const removedListeners = abortRemoved.map(([, listener]) => listener);
    expect(abortRemoved).toHaveLength(abortAdded.length);
    for (const [, listener] of abortAdded) {
      expect(removedListeners).toContain(listener);
    }
  });
});
