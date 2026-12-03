import type { AntonEvent } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { StreamProtocolError } from "../errors.js";
import {
  RUN_ID,
  completedEvent,
  createDeps,
  createFakeClock,
  createScriptedBody,
  createScriptedFetch,
  deltaEvent,
  frame,
  startedEvent,
  streamReply,
} from "./fixtures.js";
import type { Reply, ScriptedBody } from "./fixtures.js";
import { streamRunEvents } from "./index.js";

const CONVERSATION_ID = "conv_01ABC";
const ROUND_ONE_MESSAGE_ID = "msg_01ABC";
const ROUND_TWO_MESSAGE_ID = "msg_02DEF";
const SECRET = "SECRET_TOOL_PAYLOAD";

function envelope(seq: number) {
  return {
    version: 1,
    runId: RUN_ID,
    conversationId: CONVERSATION_ID,
    seq,
    timestamp: "2026-01-02T03:04:05.678Z",
  } as const;
}

function requestedEvent(seq: number): AntonEvent {
  return {
    ...envelope(seq),
    type: "tool.requested",
    payload: { messageId: ROUND_ONE_MESSAGE_ID, callOrdinal: 1, toolId: "echo" },
  };
}

function startedToolEvent(seq: number): AntonEvent {
  return { ...envelope(seq), type: "tool.started", payload: { callOrdinal: 1, toolId: "echo" } };
}

function toolCompletedEvent(seq: number): AntonEvent {
  return {
    ...envelope(seq),
    type: "tool.completed",
    payload: {
      callOrdinal: 1,
      toolId: "echo",
      executionId: "exec_01ABC",
      durationMs: 7,
      outcome: { status: "succeeded", resultChars: 5, truncated: false },
    },
  };
}

function assistantMessageEvent(seq: number, messageId: string, text: string): AntonEvent {
  return { ...envelope(seq), type: "assistant.message", payload: { messageId, text } };
}

/** A two-round run: text, one tool call, then the final answer. Seq 1 to 8. */
function toolRun(): AntonEvent[] {
  return [
    startedEvent(1),
    deltaEvent(2, "Let me check."),
    assistantMessageEvent(3, ROUND_ONE_MESSAGE_ID, "Let me check."),
    requestedEvent(4),
    startedToolEvent(5),
    toolCompletedEvent(6),
    {
      ...envelope(7),
      type: "assistant.delta",
      payload: { messageId: ROUND_TWO_MESSAGE_ID, text: "Done." },
    },
    completedEvent(8),
  ];
}

function finishedBody(...chunks: string[]): ScriptedBody {
  const body = createScriptedBody();
  chunks.forEach((chunk) => {
    body.push(chunk);
  });
  body.close();
  return body;
}

function setup(replies: readonly Reply[]) {
  const clock = createFakeClock();
  const scripted = createScriptedFetch(replies);
  const deps = createDeps(scripted, clock);
  return { clock, scripted, start: () => streamRunEvents(deps, RUN_ID) };
}

async function collect(stream: AsyncGenerator<AntonEvent, void, void>): Promise<AntonEvent[]> {
  const events: AntonEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

const types = (events: readonly AntonEvent[]): string[] => events.map((event) => event.type);
const seqs = (events: readonly AntonEvent[]): number[] => events.map((event) => event.seq);

describe("streamRunEvents: tool events", () => {
  it("delivers tool frames as known events, unchanged and in order", async () => {
    const run = toolRun();
    const { scripted, start } = setup([streamReply(finishedBody(...run.map(frame)))]);

    const events = await collect(start());

    expect(events).toEqual(run);
    expect(types(events)).toEqual([
      "run.started",
      "assistant.delta",
      "assistant.message",
      "tool.requested",
      "tool.started",
      "tool.completed",
      "assistant.delta",
      "run.completed",
    ]);
    expect(scripted.requests).toHaveLength(1);
  });

  it("does not treat a tool event as terminal: it reconnects when the body ends before one", async () => {
    const first = finishedBody(
      frame(startedEvent(1)),
      frame(requestedEvent(2)),
      frame(startedToolEvent(3)),
      frame(toolCompletedEvent(4)),
    );
    const second = finishedBody(frame(completedEvent(5)));
    const { clock, scripted, start } = setup([streamReply(first), streamReply(second)]);
    const done = collect(start());

    await clock.fireWhenSet(250);

    expect(seqs(await done)).toEqual([1, 2, 3, 4, 5]);
    expect(scripted.requests[1]?.headers.get("last-event-id")).toBe("4");
  });

  it("resumes across a drop in the middle of a tool call without a gap or a duplicate", async () => {
    const run = toolRun();
    const first = finishedBody(...run.slice(0, 5).map(frame));
    const second = finishedBody(...run.slice(4).map(frame));
    const { clock, scripted, start } = setup([streamReply(first), streamReply(second)]);
    const done = collect(start());

    await clock.fireWhenSet(250);
    const events = await done;

    expect(seqs(events)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(events).toEqual(run);
    expect(scripted.requests[1]?.headers.get("last-event-id")).toBe("5");
  });

  it("drops a tool event the server replays again after a reconnect", async () => {
    const run = toolRun();
    const first = finishedBody(...run.slice(0, 6).map(frame));
    const second = finishedBody(...run.slice(3).map(frame));
    const { clock, start } = setup([streamReply(first), streamReply(second)]);
    const done = collect(start());

    await clock.fireWhenSet(250);

    expect(seqs(await done)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("reconnects once on a gap that swallowed a tool event and then continues", async () => {
    const run = toolRun();
    const gappy = createScriptedBody();
    gappy.push(frame(run[0] as AntonEvent));
    gappy.push(frame(run[1] as AntonEvent));
    gappy.push(frame(run[3] as AntonEvent));
    const replay = finishedBody(...run.slice(2).map(frame));
    const { scripted, start } = setup([streamReply(gappy), streamReply(replay)]);

    const events = await collect(start());

    expect(seqs(events)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(scripted.requests[1]?.headers.get("last-event-id")).toBe("2");
  });

  it("resumes with Last-Event-ID inside a tool call when afterSeq is set", async () => {
    const run = toolRun();
    const body = finishedBody(...run.slice(4).map(frame));
    const clock = createFakeClock();
    const scripted = createScriptedFetch([streamReply(body)]);

    const events = await collect(
      streamRunEvents(createDeps(scripted, clock), RUN_ID, { afterSeq: 4 }),
    );

    expect(scripted.requests[0]?.headers.get("last-event-id")).toBe("4");
    expect(types(events)).toEqual([
      "tool.started",
      "tool.completed",
      "assistant.delta",
      "run.completed",
    ]);
  });

  it("skips an unknown future type between tool events and keeps its seq", async () => {
    const future = JSON.stringify({ ...envelope(4), type: "tool.progress", payload: { pct: 50 } });
    const body = finishedBody(
      frame(startedEvent(1)),
      frame(requestedEvent(2)),
      frame(startedToolEvent(3)),
      `id: 4\nevent: tool.progress\ndata: ${future}\n\n`,
      frame(toolCompletedEvent(5)),
      frame(completedEvent(6)),
    );
    const { scripted, start } = setup([streamReply(body)]);

    const events = await collect(start());

    expect(seqs(events)).toEqual([1, 2, 3, 5, 6]);
    expect(scripted.requests).toHaveLength(1);
  });

  it("skips a tool event of a newer version without a gap", async () => {
    const newer = JSON.stringify({ ...startedToolEvent(3), version: 2 });
    const body = finishedBody(
      frame(startedEvent(1)),
      frame(requestedEvent(2)),
      `id: 3\nevent: tool.started\ndata: ${newer}\n\n`,
      frame(toolCompletedEvent(4)),
      frame(completedEvent(5)),
    );
    const { scripted, start } = setup([streamReply(body)]);

    expect(seqs(await collect(start()))).toEqual([1, 2, 4, 5]);
    expect(scripted.requests).toHaveLength(1);
  });

  describe("invalid tool payloads", () => {
    const requested = requestedEvent(2);
    const completed = toolCompletedEvent(2) as Extract<AntonEvent, { type: "tool.completed" }>;

    it.each([
      ["a callOrdinal of 0", { ...requested, payload: { ...requested.payload, callOrdinal: 0 } }],
      [
        "a toolId with upper case",
        { ...requested, payload: { ...requested.payload, toolId: "Echo" } },
      ],
      ["an extra key", { ...requested, payload: { ...requested.payload, arguments: SECRET } }],
      ["a missing messageId", { ...requested, payload: { callOrdinal: 1, toolId: "echo" } }],
      [
        "an unknown outcome status",
        { ...completed, payload: { ...completed.payload, outcome: { status: SECRET } } },
      ],
      [
        "a failed outcome without a code",
        { ...completed, payload: { ...completed.payload, outcome: { status: "failed" } } },
      ],
      [
        "an outcome carrying the result text",
        {
          ...completed,
          payload: {
            ...completed.payload,
            outcome: { status: "succeeded", resultChars: 1, truncated: false, text: SECRET },
          },
        },
      ],
      [
        "a bad executionId",
        { ...completed, payload: { ...completed.payload, executionId: SECRET } },
      ],
    ])("raises StreamProtocolError for %s, like any invalid event", async (_name, bad) => {
      const { clock, start } = setup([
        streamReply(finishedBody(frame(startedEvent(1)), `data: ${JSON.stringify(bad)}\n\n`)),
      ]);

      const failure = await collect(start()).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(StreamProtocolError);
      expect((failure as Error).message).not.toContain(SECRET);
      expect(clock.pending()).toBe(0);
    });
  });
});
