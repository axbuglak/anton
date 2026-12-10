import { ApiError, NetworkError, ReplayGapError, StreamAbandonedError } from "@anton/api-client";
import type { ApiClient, StreamOptions } from "@anton/api-client";
import type { MessageDto, RunDto } from "@anton/shared";
import { act, cleanup, renderHook } from "@testing-library/react";
import { Activity, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { conversationDto, messageDto } from "../testing/chat-fixtures.js";
import {
  TEST_ASSISTANT_MESSAGE_ID,
  TEST_CONVERSATION_ID,
  TEST_RUN_ID,
  TEST_SECOND_ASSISTANT_MESSAGE_ID,
  TEST_USER_MESSAGE_ID,
  approvalRequired,
  assistantMessage,
  delta,
  resetEventSeq,
  runCancelled,
  runCompleted,
  runFailed,
  runStarted,
  toolCompleted,
  toolRequested,
  toolStarted,
} from "../testing/events.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { createScriptedRun } from "../testing/scripted-run.js";
import type { UseRunOptions } from "./chat-types.js";
import type { FrameScheduler } from "./frame-batcher.js";
import { useRun } from "./use-run.js";

const OTHER_CONVERSATION_ID = "conv_TEST2";
const OTHER_RUN_ID = "run_TEST2";
const MICROTASK_ROUNDS = 20;

/** Lets pending promise chains finish inside act, so React state is flushed. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let round = 0; round < MICROTASK_ROUNDS; round += 1) await Promise.resolve();
  });
}

function createManualFrames() {
  const queued = new Set<() => void>();
  const schedule: FrameScheduler = (callback) => {
    queued.add(callback);
    return () => queued.delete(callback);
  };
  return {
    schedule,
    get pending() {
      return queued.size;
    },
    runFrame() {
      const callbacks = [...queued];
      queued.clear();
      act(() => {
        callbacks.forEach((callback) => {
          callback();
        });
      });
    },
  };
}

interface Server {
  activeRunId: string | null;
  messages: MessageDto[];
  /** Makes `getConversation` fail from the very first call (the mount effect runs inside render). */
  conversationError?: Error;
  /** What the stored run says. Default: `completed`, so a lost stream reloads as before. */
  runStatus?: RunDto["status"];
}

function replayGap(): ReplayGapError {
  return new ReplayGapError({ code: "replay_gap", status: 410, requestId: "req_1" });
}

function apiError(code: ConstructorParameters<typeof ApiError>[0]["code"], status: number) {
  return new ApiError({ code, status, requestId: "req_1" });
}

/** Lets a test hide and show the hook's tree (<Activity>): effects clean up and run again. */
let setActivityMode: (mode: "visible" | "hidden") => void = () => undefined;

function ActivityToggle({ children }: { readonly children: ReactNode }) {
  const [mode, setMode] = useState<"visible" | "hidden">("visible");
  setActivityMode = setMode;
  return <Activity mode={mode}>{children}</Activity>;
}

interface SetupOptions {
  readonly conversationId?: string | null;
  readonly strict?: boolean;
  readonly server?: Partial<Server>;
  /** Uses the hook's own frame scheduler instead of the manual one. */
  readonly defaultFrames?: boolean;
}

function setup(setupOptions: SetupOptions = {}) {
  const server: Server = { activeRunId: null, messages: [], ...setupOptions.server };
  const run = createScriptedRun();
  const frames = createManualFrames();
  const streamOptions: StreamOptions[] = [];
  const onConversationCreated = vi.fn<(id: string) => void>();

  const sendMessage = vi.fn<ApiClient["sendMessage"]>(() =>
    Promise.resolve({ runId: TEST_RUN_ID }),
  );
  const cancelRun = vi.fn<ApiClient["cancelRun"]>(() =>
    Promise.resolve({ outcome: "cancel_requested" }),
  );
  const createConversation = vi.fn(() => Promise.resolve(conversationDto()));
  const getConversation = vi.fn((id: string) =>
    server.conversationError === undefined
      ? Promise.resolve(conversationDto({ id, activeRunId: server.activeRunId }))
      : Promise.reject(server.conversationError),
  );
  const listMessages = vi.fn(() => Promise.resolve({ items: server.messages, nextCursor: null }));
  const getRun = vi.fn((id: string) =>
    Promise.resolve({
      id,
      conversationId: TEST_CONVERSATION_ID,
      status: server.runStatus ?? "completed",
      providerId: "fake",
      modelId: null,
      userMessageId: TEST_USER_MESSAGE_ID,
      assistantMessageId: null,
      startedAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-02T03:04:05.000Z",
      completedAt: null,
      error: null,
      finishReason: null,
      usage: null,
      sources: [],
    } as RunDto),
  );
  const streamRunEvents = vi.fn((runId: string, options?: StreamOptions) => {
    if (options !== undefined) streamOptions.push(options);
    return run.stream(runId, options);
  });
  const api = createFakeApiClient(undefined, {
    sendMessage,
    cancelRun,
    createConversation,
    getConversation,
    listMessages,
    getRun,
    streamRunEvents,
  });

  let renders = 0;
  const wrapper = ({ children }: { readonly children: ReactNode }) => {
    return (
      <ApiProvider client={api}>
        <ActivityToggle>{children}</ActivityToggle>
      </ApiProvider>
    );
  };
  const rendered = renderHook(
    (props: { readonly conversationId: string | null }) => {
      renders += 1;
      const options: UseRunOptions = {
        conversationId: props.conversationId,
        onConversationCreated,
        ...(setupOptions.defaultFrames === true ? {} : { scheduleFrame: frames.schedule }),
      };
      return useRun(options);
    },
    {
      wrapper,
      // The option, not a <StrictMode> in the wrapper: only it makes React run effects twice here.
      reactStrictMode: setupOptions.strict === true,
      initialProps: {
        conversationId:
          setupOptions.conversationId === undefined
            ? TEST_CONVERSATION_ID
            : setupOptions.conversationId,
      },
    },
  );

  return {
    ...rendered,
    server,
    run,
    frames,
    streamOptions,
    onConversationCreated,
    sendMessage,
    cancelRun,
    createConversation,
    getConversation,
    listMessages,
    streamRunEvents,
    get renders() {
      return renders;
    },
  };
}

type Harness = ReturnType<typeof setup>;

/** Mounts, waits for the history, sends "Hi" and waits for the stream to attach. */
async function startRun(harness: Harness, text = "Hi"): Promise<void> {
  await settle();
  await act(async () => {
    await harness.result.current.send(text);
  });
  await settle();
}

async function pushEvents(harness: Harness, ...events: Parameters<Harness["run"]["push"]>[0][]) {
  events.forEach((event) => {
    harness.run.push(event);
  });
  await settle();
}

function assistantText(harness: Harness): string | undefined {
  return harness.result.current.messages.find((message) => message.role === "assistant")?.text;
}

const USER_ROW = messageDto({ id: TEST_USER_MESSAGE_ID, role: "user", text: "Hi" });

beforeEach(() => {
  resetEventSeq();
});

/** A reattach replays the run from its first event, so the scripted seq numbers start again. */
function replayFromStart(): void {
  resetEventSeq();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("history", () => {
  it("loads the persisted messages on mount", async () => {
    const harness = setup({
      server: {
        messages: [
          USER_ROW,
          messageDto({ id: TEST_ASSISTANT_MESSAGE_ID, role: "assistant", text: "Hello" }),
        ],
      },
    });
    expect(harness.result.current.historyState).toBe("loading");

    await settle();

    expect(harness.result.current.historyState).toBe("ready");
    expect(harness.result.current.messages.map((message) => message.text)).toEqual(["Hi", "Hello"]);
    expect(harness.result.current.status).toBe("idle");
  });

  it("is ready and empty without a conversation, and loads nothing", async () => {
    const harness = setup({ conversationId: null });
    await settle();

    expect(harness.result.current).toMatchObject({ historyState: "ready", messages: [] });
    expect(harness.listMessages).not.toHaveBeenCalled();
  });

  it("reports a failed load and recovers through reloadHistory", async () => {
    const harness = setup();
    harness.listMessages.mockRejectedValueOnce(new NetworkError());
    await settle();
    expect(harness.result.current.historyState).toBe("error");

    harness.server.messages = [USER_ROW];
    act(() => {
      harness.result.current.reloadHistory();
    });
    await settle();

    expect(harness.result.current.historyState).toBe("ready");
    expect(harness.result.current.messages).toHaveLength(1);
  });

  it("reports not_found, without an error banner, when the conversation does not exist", async () => {
    const harness = setup({
      server: { conversationError: apiError("conversation_not_found", 404) },
    });

    await settle();

    expect(harness.result.current).toMatchObject({
      historyState: "not_found",
      error: null,
      messages: [],
      canSend: false,
    });
    expect(harness.listMessages).not.toHaveBeenCalled();
  });

  it("reports not_found when the messages of a vanished conversation are refused", async () => {
    const harness = setup();
    harness.listMessages.mockRejectedValueOnce(apiError("conversation_not_found", 404));

    await settle();

    expect(harness.result.current.historyState).toBe("not_found");
  });

  it("does not accept a send into a conversation that is not found", async () => {
    const harness = setup({
      server: { conversationError: apiError("conversation_not_found", 404) },
    });
    await settle();

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Hi");
    });

    expect(outcome).toEqual({ accepted: false });
    expect(harness.sendMessage).not.toHaveBeenCalled();
  });

  it("leaves not_found when another conversation is opened", async () => {
    const harness = setup({
      server: { conversationError: apiError("conversation_not_found", 404) },
    });
    await settle();

    delete harness.server.conversationError;
    harness.rerender({ conversationId: OTHER_CONVERSATION_ID });
    await settle();

    expect(harness.result.current.historyState).toBe("ready");
  });

  it("keeps every other load failure an error", async () => {
    const harness = setup({ server: { conversationError: apiError("internal_error", 500) } });

    await settle();

    expect(harness.result.current.historyState).toBe("error");
  });

  it("does not accept a send while the history is loading", async () => {
    const harness = setup();

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Hi");
    });

    expect(outcome).toEqual({ accepted: false });
    expect(harness.sendMessage).not.toHaveBeenCalled();
  });

  it("exposes canSend: false while the history loads, true once it is ready", async () => {
    const harness = setup();
    expect(harness.result.current.canSend).toBe(false);

    await settle();

    expect(harness.result.current.canSend).toBe(true);
  });

  it("allows sending after the history failed to load", async () => {
    const harness = setup();
    harness.listMessages.mockRejectedValueOnce(new NetworkError());
    await settle();

    expect(harness.result.current.historyState).toBe("error");
    expect(harness.result.current.canSend).toBe(true);
  });
});

describe("send and stream", () => {
  it("goes from sending to streaming to completed", async () => {
    const harness = setup();
    await settle();

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Hi");
    });
    await settle();

    expect(outcome).toEqual({ accepted: true });
    expect(harness.sendMessage).toHaveBeenCalledExactlyOnceWith(TEST_CONVERSATION_ID, "Hi", {
      signal: expect.any(AbortSignal) as AbortSignal,
    });
    expect(harness.result.current.status).toBe("streaming");
    expect(harness.run.calls).toEqual([{ runId: TEST_RUN_ID, afterSeq: 0 }]);

    await pushEvents(
      harness,
      runStarted(),
      delta("Hel"),
      delta("lo"),
      assistantMessage("Hello"),
      runCompleted(),
    );
    harness.frames.runFrame();

    expect(harness.result.current.status).toBe("completed");
    expect(harness.result.current.messages).toEqual([
      { key: "local_1", id: TEST_USER_MESSAGE_ID, role: "user", status: "complete", text: "Hi" },
      {
        key: TEST_ASSISTANT_MESSAGE_ID,
        id: TEST_ASSISTANT_MESSAGE_ID,
        role: "assistant",
        status: "complete",
        text: "Hello",
      },
    ]);
  });

  it("shows the message as sending until the server accepts it", async () => {
    const harness = setup();
    await settle();
    let release: (value: { runId: string }) => void = () => undefined;
    harness.sendMessage.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Hi");
    });

    expect(harness.result.current.status).toBe("sending");
    expect(harness.result.current.messages[0]).toMatchObject({ status: "sending", text: "Hi" });

    await act(async () => {
      release({ runId: TEST_RUN_ID });
      await pending;
    });
    expect(harness.result.current.status).toBe("streaming");
  });

  it("exposes canSend: false while sending and streaming, true again when done", async () => {
    const harness = setup();
    await settle();
    let release: (value: { runId: string }) => void = () => undefined;
    harness.sendMessage.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Hi");
    });
    expect(harness.result.current.canSend).toBe(false);

    await act(async () => {
      release({ runId: TEST_RUN_ID });
      await pending;
    });
    expect(harness.result.current.canSend).toBe(false);

    await pushEvents(harness, runStarted(), assistantMessage(), runCompleted());
    expect(harness.result.current.canSend).toBe(true);
  });

  it("refuses a second send while a run is active", async () => {
    const harness = setup();
    await startRun(harness);

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Again");
    });

    expect(outcome).toEqual({ accepted: false });
    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("batches a burst of deltas into one render per frame", async () => {
    const harness = setup();
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("a"));
    expect(assistantText(harness)).toBe("a");

    const rendersBefore = harness.renders;
    await pushEvents(harness, delta("b"), delta("c"), delta("d"), delta("e"));
    expect(harness.renders).toBe(rendersBefore);
    expect(assistantText(harness)).toBe("a");
    expect(harness.frames.pending).toBe(1);

    harness.frames.runFrame();

    expect(harness.renders).toBe(rendersBefore + 1);
    expect(assistantText(harness)).toBe("abcde");
  });

  it("flushes pending text before a terminal event, without waiting for a frame", async () => {
    const harness = setup();
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("Par"), delta("tial"), runFailed());

    expect(harness.frames.pending).toBe(0);
    expect(harness.result.current.status).toBe("failed");
    expect(harness.result.current.messages.at(-1)).toMatchObject({
      status: "failed",
      text: "Partial",
    });
    expect(harness.result.current.error).toMatchObject({ code: "unavailable", retryable: true });
  });

  it("shows only the fixed text for a failed run", async () => {
    const harness = setup();
    await startRun(harness);
    await pushEvents(
      harness,
      runStarted(),
      runFailed({
        messageId: null,
        error: { code: "internal", message: "<script>alert(1)</script>", retryable: false },
      }),
    );

    expect(JSON.stringify(harness.result.current.error)).not.toContain("script");
    expect(harness.result.current.canRetry).toBe(false);
  });

  it("treats a stream that ends without a terminal event as trouble and recovers", async () => {
    const harness = setup();
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("Hel"));
    harness.server.messages = [
      USER_ROW,
      messageDto({ id: TEST_ASSISTANT_MESSAGE_ID, role: "assistant", text: "Hello" }),
    ];

    harness.run.end();
    await settle();

    expect(harness.result.current.status).toBe("idle");
    expect(assistantText(harness)).toBe("Hello");
  });

  it("fails with a fixed message for an unrecoverable stream error", async () => {
    const harness = setup();
    await startRun(harness);

    harness.run.fail(new Error("<script>boom</script>"));
    await settle();

    expect(harness.result.current.status).toBe("failed");
    expect(harness.result.current.error).toEqual({
      code: "unknown",
      message: "Something went wrong.",
      retryable: false,
      reloadable: true,
    });
    expect(harness.result.current.canRetry).toBe(false);
  });

  it.each(["internal_error", "sse_capacity", "shutting_down"] as const)(
    "does not offer a retry after the stream failed with %s (the message may be answered)",
    async (code) => {
      const harness = setup();
      await startRun(harness);

      harness.run.fail(apiError(code, 503));
      await settle();

      expect(harness.result.current.status).toBe("failed");
      expect(harness.result.current.error).toMatchObject({
        code,
        retryable: false,
        reloadable: true,
      });
      expect(harness.result.current.canRetry).toBe(false);
    },
  );
});

describe("retry", () => {
  it("sends the same text again as a new message after a retryable failure", async () => {
    const harness = setup();
    await startRun(harness, "Question");
    await pushEvents(harness, runStarted(), runFailed({ messageId: null }));
    expect(harness.result.current.canRetry).toBe(true);

    harness.sendMessage.mockResolvedValueOnce({ runId: OTHER_RUN_ID });
    act(() => {
      harness.result.current.retry();
    });
    await settle();

    expect(harness.sendMessage).toHaveBeenCalledTimes(2);
    expect(harness.sendMessage.mock.calls[1]?.[1]).toBe("Question");
    expect(harness.result.current.status).toBe("streaming");
    expect(harness.result.current.error).toBeNull();
    expect(harness.run.calls.at(-1)).toEqual({ runId: OTHER_RUN_ID, afterSeq: 0 });
    expect(
      harness.result.current.messages.filter((message) => message.role === "user"),
    ).toHaveLength(2);
  });

  it("offers a retry after a send that was provably not accepted", async () => {
    const harness = setup();
    await settle();
    harness.sendMessage.mockRejectedValueOnce(apiError("capacity_exceeded", 503));
    await act(async () => {
      await harness.result.current.send("Question");
    });

    expect(harness.result.current.canRetry).toBe(true);
  });

  it("does not offer a retry after the stream was lost, so the message cannot be sent twice", async () => {
    const harness = setup();
    await startRun(harness, "Question");
    await pushEvents(harness, runStarted(), delta("Par"));
    harness.server.activeRunId = TEST_RUN_ID;
    harness.server.messages = [USER_ROW];
    harness.run.fail(replayGap());
    await settle();
    harness.run.fail(replayGap());
    await settle();

    expect(harness.result.current.error?.code).toBe("connection_lost");
    expect(harness.result.current.canRetry).toBe(false);
    act(() => {
      harness.result.current.retry();
    });
    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the error is not retryable", async () => {
    const harness = setup();
    await startRun(harness);
    harness.sendMessage.mockRejectedValueOnce(apiError("invalid_text", 400));
    await act(async () => {
      await harness.result.current.send("   ");
    });
    expect(harness.result.current.canRetry).toBe(false);

    act(() => {
      harness.result.current.retry();
    });

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("cancel", () => {
  it("shows stopping until the server confirms with run.cancelled", async () => {
    const harness = setup();
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("Par"));

    act(() => {
      harness.result.current.cancel();
    });
    await settle();

    expect(harness.cancelRun).toHaveBeenCalledWith(TEST_RUN_ID, {
      signal: expect.any(AbortSignal) as AbortSignal,
    });
    expect(harness.result.current).toMatchObject({ isStopping: true, status: "streaming" });

    await pushEvents(harness, runCancelled());

    expect(harness.result.current).toMatchObject({ isStopping: false, status: "cancelled" });
    expect(harness.result.current.messages.at(-1)).toMatchObject({
      status: "cancelled",
      text: "Par",
    });
  });

  it("asks the server only once for repeated clicks", async () => {
    const harness = setup();
    await startRun(harness);

    act(() => {
      harness.result.current.cancel();
      harness.result.current.cancel();
    });
    await settle();
    act(() => {
      harness.result.current.cancel();
    });

    expect(harness.cancelRun).toHaveBeenCalledTimes(1);
  });

  it("keeps the run going when the server says it is no longer active", async () => {
    const harness = setup();
    await startRun(harness);
    harness.cancelRun.mockResolvedValueOnce({ outcome: "not_active" });

    act(() => {
      harness.result.current.cancel();
    });
    await settle();

    expect(harness.result.current.error).toBeNull();
    expect(harness.result.current.status).toBe("streaming");
  });

  it("shows a fixed error and stops waiting when cancel fails", async () => {
    const harness = setup();
    await startRun(harness);
    harness.cancelRun.mockRejectedValueOnce(new NetworkError());

    act(() => {
      harness.result.current.cancel();
    });
    await settle();

    expect(harness.result.current).toMatchObject({ isStopping: false, status: "streaming" });
    expect(harness.result.current.error?.code).toBe("network");
  });

  it("cancels as soon as the run id arrives when requested while sending", async () => {
    const harness = setup();
    await settle();
    let release: (value: { runId: string }) => void = () => undefined;
    harness.sendMessage.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Hi");
    });

    act(() => {
      harness.result.current.cancel();
    });
    expect(harness.cancelRun).not.toHaveBeenCalled();
    expect(harness.result.current.isStopping).toBe(true);

    await act(async () => {
      release({ runId: TEST_RUN_ID });
      await pending;
    });

    expect(harness.cancelRun).toHaveBeenCalledWith(TEST_RUN_ID, expect.anything());
  });

  it("does nothing when no run is active", async () => {
    const harness = setup();
    await settle();

    act(() => {
      harness.result.current.cancel();
    });

    expect(harness.cancelRun).not.toHaveBeenCalled();
    expect(harness.result.current.isStopping).toBe(false);
  });
});

describe("reconnecting", () => {
  it("shows reconnecting from the client hint until the next event", async () => {
    const harness = setup();
    await startRun(harness);
    const onReconnect = harness.streamOptions[0]?.onReconnect;

    act(() => {
      onReconnect?.({ attempt: 1, delayMs: 100, lastSeq: 0 });
    });
    expect(harness.result.current.isReconnecting).toBe(true);

    await pushEvents(harness, runStarted());
    expect(harness.result.current.isReconnecting).toBe(false);
  });
});

describe("recovery", () => {
  async function runWithPartialAnswer(harness: Harness): Promise<void> {
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("Hel"));
    harness.server.activeRunId = TEST_RUN_ID;
    harness.server.messages = [
      USER_ROW,
      messageDto({
        id: TEST_ASSISTANT_MESSAGE_ID,
        role: "assistant",
        status: "streaming",
        text: "Hel",
      }),
    ];
  }

  it("reloads and reattaches from the start after a replay gap, without doubling text", async () => {
    const harness = setup();
    await runWithPartialAnswer(harness);

    harness.run.fail(replayGap());
    await settle();

    expect(harness.run.calls).toEqual([
      { runId: TEST_RUN_ID, afterSeq: 0 },
      { runId: TEST_RUN_ID, afterSeq: 0 },
    ]);
    expect(harness.result.current.status).toBe("streaming");
    expect(harness.result.current.messages.map((message) => message.id)).toEqual([
      TEST_USER_MESSAGE_ID,
      TEST_ASSISTANT_MESSAGE_ID,
    ]);

    replayFromStart();
    await pushEvents(harness, runStarted(), delta("Hel"));
    expect(assistantText(harness)).toBe("Hel");
    harness.frames.runFrame();
    await pushEvents(harness, delta("lo"), assistantMessage("Hello"), runCompleted());
    harness.frames.runFrame();

    expect(harness.result.current.status).toBe("completed");
    expect(assistantText(harness)).toBe("Hello");
    expect(harness.result.current.messages).toHaveLength(2);
  });

  it("fails with a lost connection when the second attempt breaks before any event", async () => {
    const harness = setup();
    await runWithPartialAnswer(harness);

    harness.run.fail(replayGap());
    await settle();
    harness.run.fail(replayGap());
    await settle();

    expect(harness.run.calls).toHaveLength(2);
    expect(harness.result.current.status).toBe("failed");
    expect(harness.result.current.error).toMatchObject({
      code: "connection_lost",
      retryable: false,
      reloadable: true,
    });
    expect(harness.result.current.canRetry).toBe(false);
  });

  it("allows another recovery once events flowed again", async () => {
    const harness = setup();
    await runWithPartialAnswer(harness);
    harness.run.fail(replayGap());
    await settle();
    replayFromStart();
    await pushEvents(harness, runStarted());

    harness.run.fail(replayGap());
    await settle();

    expect(harness.result.current.status).toBe("streaming");
    expect(harness.run.calls).toHaveLength(3);
  });

  it("shows what was saved when the run ended while the connection was down", async () => {
    const harness = setup();
    await runWithPartialAnswer(harness);
    harness.server.activeRunId = null;
    harness.server.messages = [
      USER_ROW,
      messageDto({ id: TEST_ASSISTANT_MESSAGE_ID, role: "assistant", text: "Hello" }),
    ];

    harness.run.fail(new StreamAbandonedError());
    await settle();

    expect(harness.result.current.status).toBe("idle");
    expect(harness.result.current.error).toBeNull();
    expect(assistantText(harness)).toBe("Hello");
    expect(harness.run.calls).toHaveLength(1);
  });

  it.each(["failed", "cancelled", "complete"] as const)(
    "does not double the text when the run ended as %s between the two reads",
    async (status) => {
      const harness = setup();
      await runWithPartialAnswer(harness);
      // The run is still active when the conversation is read, and over when the messages are.
      harness.server.messages = [
        USER_ROW,
        messageDto({ id: TEST_ASSISTANT_MESSAGE_ID, role: "assistant", status, text: "Par" }),
      ];

      harness.run.fail(replayGap());
      await settle();
      replayFromStart();
      await pushEvents(harness, runStarted(), delta("Par"), delta("tial"));
      harness.frames.runFrame();

      expect(assistantText(harness)).toBe("Partial");
    },
  );

  it("recovers from a run that the server no longer knows", async () => {
    const harness = setup();
    await runWithPartialAnswer(harness);
    harness.server.activeRunId = null;
    harness.server.messages = [
      USER_ROW,
      messageDto({
        id: TEST_ASSISTANT_MESSAGE_ID,
        role: "assistant",
        status: "failed",
        text: "Hel",
      }),
    ];

    harness.run.fail(apiError("run_not_found", 404));
    await settle();

    expect(harness.result.current.status).toBe("idle");
    expect(harness.result.current.messages.at(-1)).toMatchObject({ status: "failed", text: "Hel" });
  });

  it("offers reloadHistory after the connection was lost", async () => {
    const harness = setup();
    await runWithPartialAnswer(harness);
    harness.run.fail(replayGap());
    await settle();
    harness.run.fail(replayGap());
    await settle();
    expect(harness.result.current.status).toBe("failed");

    harness.server.activeRunId = null;
    harness.server.messages = [USER_ROW];
    act(() => {
      harness.result.current.reloadHistory();
    });
    await settle();

    expect(harness.result.current.status).toBe("idle");
    expect(harness.result.current.error).toBeNull();
  });

  it("reattaches from the start when the conversation opens with an active run", async () => {
    const harness = setup({
      server: {
        activeRunId: TEST_RUN_ID,
        messages: [
          USER_ROW,
          messageDto({
            id: TEST_ASSISTANT_MESSAGE_ID,
            role: "assistant",
            status: "streaming",
            text: "Hel",
          }),
        ],
      },
    });
    await settle();

    expect(harness.run.calls).toEqual([{ runId: TEST_RUN_ID, afterSeq: 0 }]);
    expect(harness.result.current.status).toBe("streaming");

    await pushEvents(harness, runStarted(), delta("Hel"), delta("lo"));
    harness.frames.runFrame();

    expect(assistantText(harness)).toBe("Hello");
    await pushEvents(harness, assistantMessage("Hello"), runCompleted());
    expect(harness.result.current.status).toBe("completed");
    expect(harness.result.current.messages).toHaveLength(2);
  });
});

describe("reloadHistory", () => {
  it("is ignored while a send is in flight, so the optimistic message stays", async () => {
    const harness = setup();
    await settle();
    let release: (value: { runId: string }) => void = () => undefined;
    harness.sendMessage.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Hi");
    });
    const loadsBefore = harness.listMessages.mock.calls.length;

    act(() => {
      harness.result.current.reloadHistory();
    });
    await settle();

    expect(harness.listMessages).toHaveBeenCalledTimes(loadsBefore);
    expect(harness.result.current.messages[0]).toMatchObject({ status: "sending", text: "Hi" });

    await act(async () => {
      release({ runId: TEST_RUN_ID });
      await pending;
    });
    expect(harness.result.current.status).toBe("streaming");
  });

  it("shows an unexpected error as unknown instead of a lost connection", async () => {
    const harness = setup();
    await settle();
    harness.getConversation.mockRejectedValueOnce(new TypeError("boom: secret text"));

    act(() => {
      harness.result.current.reloadHistory();
    });
    await settle();

    expect(harness.result.current.status).toBe("failed");
    expect(harness.result.current.error).toMatchObject({
      code: "unknown",
      retryable: false,
      reloadable: true,
    });
    expect(JSON.stringify(harness.result.current.error)).not.toContain("secret");
  });

  it("still reports a lost connection for a network failure", async () => {
    const harness = setup();
    await settle();
    harness.getConversation.mockRejectedValueOnce(new NetworkError());

    act(() => {
      harness.result.current.reloadHistory();
    });
    await settle();

    expect(harness.result.current.error?.code).toBe("connection_lost");
  });
});

describe("send failures", () => {
  it("attaches to the run in progress on conversation_busy and keeps the draft", async () => {
    const harness = setup();
    await settle();
    harness.server.activeRunId = OTHER_RUN_ID;
    harness.server.messages = [USER_ROW];
    harness.sendMessage.mockRejectedValueOnce(apiError("conversation_busy", 409));

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Second");
    });
    await settle();

    expect(outcome).toEqual({ accepted: false });
    expect(harness.run.calls).toEqual([{ runId: OTHER_RUN_ID, afterSeq: 0 }]);
    expect(harness.result.current.status).toBe("streaming");
    expect(harness.result.current.messages.map((message) => message.text)).toEqual(["Hi"]);
  });

  it("tells the user when the busy run ended before the reload and nothing is attached", async () => {
    const harness = setup();
    await settle();
    harness.server.messages = [USER_ROW];
    harness.sendMessage.mockRejectedValueOnce(apiError("conversation_busy", 409));

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Second");
    });
    await settle();

    expect(outcome).toEqual({ accepted: false });
    expect(harness.result.current.status).toBe("idle");
    expect(harness.result.current.messages.map((message) => message.text)).toEqual(["Hi"]);
    expect(harness.result.current.error).toEqual({
      code: "conversation_busy",
      message: "The conversation was busy. Your message was not sent.",
      retryable: false,
    });
  });

  it("does not show the busy notice when the other run is attached", async () => {
    const harness = setup();
    await settle();
    harness.server.activeRunId = OTHER_RUN_ID;
    harness.server.messages = [USER_ROW];
    harness.sendMessage.mockRejectedValueOnce(apiError("conversation_busy", 409));

    await act(async () => {
      await harness.result.current.send("Second");
    });
    await settle();

    expect(harness.result.current.error).toBeNull();
  });

  it("passes on a Stop clicked while the busy conversation was reloading", async () => {
    const harness = setup();
    await settle();
    harness.server.activeRunId = OTHER_RUN_ID;
    harness.server.messages = [USER_ROW];
    harness.sendMessage.mockRejectedValueOnce(apiError("conversation_busy", 409));
    let releaseConversation: () => void = () => undefined;
    harness.getConversation.mockImplementationOnce(
      (id: string) =>
        new Promise((resolve) => {
          releaseConversation = () => {
            resolve(conversationDto({ id, activeRunId: OTHER_RUN_ID }));
          };
        }),
    );

    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Second");
    });
    await settle();
    act(() => {
      harness.result.current.cancel();
    });
    expect(harness.cancelRun).not.toHaveBeenCalled();

    await act(async () => {
      releaseConversation();
      await pending;
    });
    await settle();

    expect(harness.cancelRun).toHaveBeenCalledExactlyOnceWith(OTHER_RUN_ID, expect.anything());
    expect(harness.result.current.isStopping).toBe(true);
  });

  it("drops a Stop clicked during the busy reload when the other run already ended", async () => {
    const harness = setup();
    await settle();
    harness.server.messages = [USER_ROW];
    harness.sendMessage.mockRejectedValueOnce(apiError("conversation_busy", 409));
    let releaseConversation: () => void = () => undefined;
    harness.getConversation.mockImplementationOnce(
      (id: string) =>
        new Promise((resolve) => {
          releaseConversation = () => {
            resolve(conversationDto({ id, activeRunId: null }));
          };
        }),
    );
    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Second");
    });
    await settle();
    act(() => {
      harness.result.current.cancel();
    });

    await act(async () => {
      releaseConversation();
      await pending;
    });
    await settle();

    expect(harness.cancelRun).not.toHaveBeenCalled();
    expect(harness.result.current.isStopping).toBe(false);
  });

  it("adopts the run when a lost response hides that the server accepted the message", async () => {
    const harness = setup();
    await settle();
    harness.server.activeRunId = TEST_RUN_ID;
    harness.server.messages = [messageDto({ id: TEST_USER_MESSAGE_ID, role: "user", text: "Hi" })];
    harness.sendMessage.mockRejectedValueOnce(new NetworkError());

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Hi");
    });
    await settle();

    expect(outcome).toEqual({ accepted: true });
    expect(harness.result.current.status).toBe("streaming");
    expect(harness.run.calls).toEqual([{ runId: TEST_RUN_ID, afterSeq: 0 }]);
    expect(harness.result.current.messages).toHaveLength(1);
  });

  it("does not claim a run of another tab as its own after a lost response", async () => {
    const harness = setup();
    await settle();
    harness.server.activeRunId = OTHER_RUN_ID;
    harness.server.messages = [
      messageDto({ id: "msg_THEIRS", role: "user", text: "Their question" }),
    ];
    harness.sendMessage.mockRejectedValueOnce(new NetworkError());

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Mine");
    });
    await settle();

    expect(outcome).toEqual({ accepted: false });
    expect(harness.run.calls).toEqual([{ runId: OTHER_RUN_ID, afterSeq: 0 }]);
    expect(harness.result.current.status).toBe("streaming");
    expect(harness.result.current.messages.map((message) => message.text)).toEqual([
      "Their question",
    ]);
  });

  it("reports a retryable error when a lost response left no active run", async () => {
    const harness = setup();
    await settle();
    harness.sendMessage.mockRejectedValueOnce(new NetworkError());

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Hi");
    });

    expect(outcome).toEqual({ accepted: false });
    expect(harness.result.current.status).toBe("idle");
    expect(harness.result.current.messages).toEqual([]);
    expect(harness.result.current.error).toMatchObject({ code: "network", retryable: true });
    expect(harness.result.current.canRetry).toBe(true);
  });

  it("reports the original failure when checking the conversation also fails", async () => {
    const harness = setup();
    await settle();
    harness.sendMessage.mockRejectedValueOnce(new NetworkError());
    harness.getConversation.mockRejectedValueOnce(new NetworkError());

    await act(async () => {
      await harness.result.current.send("Hi");
    });

    expect(harness.result.current.error).toMatchObject({
      code: "network",
      retryable: false,
      reloadable: true,
    });
    expect(harness.result.current.canRetry).toBe(false);
  });

  it("removes the message and shows a fixed error for any other rejection", async () => {
    const harness = setup();
    await settle();
    harness.sendMessage.mockRejectedValueOnce(apiError("invalid_text", 400));

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send(" ");
    });

    expect(outcome).toEqual({ accepted: false });
    expect(harness.result.current.messages).toEqual([]);
    expect(harness.result.current.error?.code).toBe("invalid_text");
    expect(harness.result.current.status).toBe("idle");
  });
});

describe("new conversation", () => {
  it("creates the conversation on the first send and keeps the live stream when the parent adopts it", async () => {
    const harness = setup({ conversationId: null });
    await settle();

    await act(async () => {
      await harness.result.current.send("Hi");
    });
    await settle();

    expect(harness.createConversation).toHaveBeenCalledTimes(1);
    expect(harness.onConversationCreated).toHaveBeenCalledExactlyOnceWith(TEST_CONVERSATION_ID);
    expect(harness.sendMessage.mock.calls[0]?.[0]).toBe(TEST_CONVERSATION_ID);
    await pushEvents(harness, runStarted(), delta("Hel"));

    harness.rerender({ conversationId: TEST_CONVERSATION_ID });
    await settle();

    expect(harness.run.isAborted).toBe(false);
    expect(harness.listMessages).not.toHaveBeenCalled();
    expect(harness.result.current.status).toBe("streaming");
    expect(harness.result.current.historyState).toBe("ready");
    expect(assistantText(harness)).toBe("Hel");

    await pushEvents(harness, assistantMessage("Hello"), runCompleted());
    expect(harness.result.current.status).toBe("completed");
    expect(harness.result.current.messages).toHaveLength(2);
    expect(harness.run.calls).toHaveLength(1);
  });

  it("ignores a conversation that was created after the conversation changed", async () => {
    const harness = setup({ conversationId: null });
    await settle();
    let release: (value: ReturnType<typeof conversationDto>) => void = () => undefined;
    // A client that ignores the abort signal: the creation still resolves late.
    harness.createConversation.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Hi");
    });

    harness.rerender({ conversationId: OTHER_CONVERSATION_ID });
    await settle();
    await act(async () => {
      release(conversationDto());
      await pending;
    });

    expect(harness.onConversationCreated).not.toHaveBeenCalled();
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(harness.result.current.status).toBe("idle");
    expect(harness.result.current.historyState).toBe("ready");
  });

  it("reuses the created conversation for the next message", async () => {
    const harness = setup({ conversationId: null });
    await settle();
    await act(async () => {
      await harness.result.current.send("Hi");
    });
    await settle();
    await pushEvents(harness, runStarted(), assistantMessage(), runCompleted());
    harness.sendMessage.mockResolvedValueOnce({ runId: OTHER_RUN_ID });

    await act(async () => {
      await harness.result.current.send("Again");
    });

    expect(harness.createConversation).toHaveBeenCalledTimes(1);
    expect(harness.sendMessage.mock.calls[1]?.[0]).toBe(TEST_CONVERSATION_ID);
  });

  it("shows a fixed error when the conversation cannot be created", async () => {
    const harness = setup({ conversationId: null });
    await settle();
    harness.createConversation.mockRejectedValueOnce(new NetworkError());

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Hi");
    });

    expect(outcome).toEqual({ accepted: false });
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(harness.onConversationCreated).not.toHaveBeenCalled();
    expect(harness.result.current.error?.code).toBe("network");
  });
});

describe("lifecycle", () => {
  it("sends once and opens one stream under StrictMode", async () => {
    const harness = setup({ strict: true });
    await settle();

    await act(async () => {
      await harness.result.current.send("Hi");
    });
    await settle();

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    expect(harness.streamRunEvents).toHaveBeenCalledTimes(1);
    expect(harness.run.isAborted).toBe(false);
    await pushEvents(harness, runStarted(), assistantMessage(), runCompleted());
    expect(harness.result.current.status).toBe("completed");
  });

  it("shows the history under StrictMode despite the doubled mount effects", async () => {
    const harness = setup({ strict: true, server: { messages: [USER_ROW] } });
    await settle();

    // Both passes of the doubled effect read the conversation. The first one is aborted before
    // it loads messages, so exactly one load decided the result.
    expect(harness.getConversation).toHaveBeenCalledTimes(2);
    expect(harness.listMessages).toHaveBeenCalledTimes(1);
    expect(harness.result.current.historyState).toBe("ready");
    expect(harness.result.current.messages).toHaveLength(1);
  });

  it("keeps sending and cancelling after the effects ran again with an adopted conversation", async () => {
    const harness = setup({ conversationId: null });
    await settle();
    await act(async () => {
      await harness.result.current.send("Hi");
    });
    await settle();
    await pushEvents(harness, runStarted(), assistantMessage(), runCompleted());
    // The parent adopts the created conversation, then the tree is hidden and shown again.
    harness.rerender({ conversationId: TEST_CONVERSATION_ID });
    await settle();
    act(() => {
      setActivityMode("hidden");
    });
    act(() => {
      setActivityMode("visible");
    });
    await settle();
    harness.sendMessage.mockResolvedValueOnce({ runId: OTHER_RUN_ID });

    let outcome: { accepted: boolean } | undefined;
    await act(async () => {
      outcome = await harness.result.current.send("Again");
    });
    await settle();

    expect(outcome).toEqual({ accepted: true });
    expect(harness.result.current.status).toBe("streaming");
    act(() => {
      harness.result.current.cancel();
    });
    await settle();
    expect(harness.cancelRun).toHaveBeenCalledWith(OTHER_RUN_ID, expect.anything());
  });

  it("aborts the stream on unmount without cancelling the run and drops the pending frame", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const harness = setup();
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("a"), delta("b"));
    expect(harness.frames.pending).toBe(1);

    harness.unmount();
    await Promise.resolve();

    expect(harness.run.isAborted).toBe(true);
    expect(harness.cancelRun).not.toHaveBeenCalled();
    expect(harness.frames.pending).toBe(0);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("leaves no timer or animation frame of its own behind on unmount", async () => {
    vi.useFakeTimers();
    const harness = setup({ defaultFrames: true });
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("a"), delta("b"));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    harness.unmount();
    await Promise.resolve();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the old stream and loads the new history when the conversation changes", async () => {
    const harness = setup();
    await startRun(harness);
    await pushEvents(harness, runStarted(), delta("a"));
    harness.server.messages = [
      messageDto({ id: "msg_OTHER", conversationId: OTHER_CONVERSATION_ID, text: "Other" }),
    ];

    harness.rerender({ conversationId: OTHER_CONVERSATION_ID });
    await settle();

    expect(harness.run.isAborted).toBe(true);
    expect(harness.cancelRun).not.toHaveBeenCalled();
    expect(harness.result.current.status).toBe("idle");
    expect(harness.result.current.messages.map((message) => message.text)).toEqual(["Other"]);
    expect(harness.result.current.historyState).toBe("ready");
  });

  it("ignores a send that was answered after the conversation changed", async () => {
    const harness = setup();
    await settle();
    let release: (value: { runId: string }) => void = () => undefined;
    harness.sendMessage.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    let pending: Promise<{ accepted: boolean }> | undefined;
    act(() => {
      pending = harness.result.current.send("Hi");
    });

    harness.rerender({ conversationId: OTHER_CONVERSATION_ID });
    await settle();
    await act(async () => {
      release({ runId: TEST_RUN_ID });
      await pending;
    });

    expect(harness.result.current.status).toBe("idle");
    expect(harness.streamRunEvents).not.toHaveBeenCalled();
  });
});

describe("runs with tool calls", () => {
  const SECOND = TEST_SECOND_ASSISTANT_MESSAGE_ID;

  it("shows one message per round and ignores the tool events", async () => {
    const harness = setup();
    await startRun(harness);

    await pushEvents(
      harness,
      runStarted(),
      delta("Let me check."),
      assistantMessage("Let me check."),
      toolRequested(),
      toolStarted(),
      toolCompleted(),
      delta("Done.", { messageId: SECOND }),
    );
    harness.frames.runFrame();
    await pushEvents(
      harness,
      assistantMessage("Done.", { messageId: SECOND }),
      runCompleted({ messageId: SECOND }),
    );

    expect(harness.result.current.status).toBe("completed");
    expect(
      harness.result.current.messages.map((message) => [
        message.role,
        message.status,
        message.text,
      ]),
    ).toEqual([
      ["user", "complete", "Hi"],
      ["assistant", "complete", "Let me check."],
      ["assistant", "complete", "Done."],
    ]);
  });

  it("reattaches over a persisted tool transcript without a stuck bubble or doubled text", async () => {
    const harness = setup({
      server: {
        activeRunId: TEST_RUN_ID,
        messages: [
          USER_ROW,
          messageDto({
            id: "msg_R1",
            role: "assistant",
            status: "complete",
            text: "",
            toolCalls: [{ id: "pc_1", toolName: "echo", argumentsPreview: "{}" }],
          }),
          messageDto({ id: "msg_T1", role: "tool", status: "complete", text: "5" }),
          messageDto({
            id: SECOND,
            role: "assistant",
            status: "streaming",
            text: "Do",
          }),
        ],
      },
    });
    await settle();

    // The turn's saved tool round is dropped until the replay rebuilds it from its events.
    expect(harness.result.current.messages.map((message) => message.id)).toEqual([
      TEST_USER_MESSAGE_ID,
    ]);

    await pushEvents(
      harness,
      runStarted(),
      assistantMessage("", { messageId: "msg_R1" }),
      toolRequested({ messageId: "msg_R1" }),
      toolStarted(),
      toolCompleted(),
      delta("Do", { messageId: SECOND }),
      delta("ne", { messageId: SECOND }),
    );
    harness.frames.runFrame();
    await pushEvents(
      harness,
      assistantMessage("Done", { messageId: SECOND }),
      runCompleted({ messageId: SECOND }),
    );

    expect(harness.result.current.status).toBe("completed");
    expect(
      harness.result.current.messages.map((message) => [message.id, message.status, message.text]),
    ).toEqual([
      [TEST_USER_MESSAGE_ID, "complete", "Hi"],
      // The tool round shows as an activity-only row from the replayed tool events.
      ["msg_R1", "complete", ""],
      [SECOND, "complete", "Done"],
    ]);
    expect(harness.result.current.messages[1]?.toolCalls).toHaveLength(1);
  });
});

describe("tool activity", () => {
  const SECOND = TEST_SECOND_ASSISTANT_MESSAGE_ID;
  const HOSTILE = '<img src=x onerror="alert(1)"> **x**';
  const savedRound = messageDto({
    id: TEST_ASSISTANT_MESSAGE_ID,
    role: "assistant",
    text: "",
    toolCalls: [{ id: "pc_1", toolName: "echo", argumentsPreview: '{"text":"hi"}' }],
  });
  const savedResult = messageDto({
    id: "msg_T1",
    role: "tool",
    text: "",
    toolResult: { toolCallId: "pc_1", status: "succeeded", durationMs: 5, preview: HOSTILE },
  });

  it("shows a call running, then done, and fills the previews once the run has ended", async () => {
    const harness = setup({ server: { messages: [USER_ROW] } });
    await startRun(harness);

    await pushEvents(harness, runStarted(), toolRequested(), toolStarted());
    expect(harness.result.current.messages.at(-1)?.toolCalls).toEqual([
      expect.objectContaining({ status: "running", argumentsPreview: null }),
    ]);

    // The saved rows exist by the time the run ends.
    harness.server.messages = [USER_ROW, savedRound, savedResult];
    await pushEvents(
      harness,
      toolCompleted({ durationMs: 7 }),
      assistantMessage("Done", { messageId: SECOND }),
      runCompleted({ messageId: SECOND }),
    );
    await settle();

    const round = harness.result.current.messages.find((m) => m.id === TEST_ASSISTANT_MESSAGE_ID);
    expect(round?.toolCalls).toEqual([
      expect.objectContaining({
        status: "done",
        durationMs: 7,
        argumentsPreview: '{"text":"hi"}',
        resultPreview: HOSTILE,
      }),
    ]);
  });

  it("keeps the live rows when the saved messages cannot be read", async () => {
    const harness = setup({ server: { messages: [USER_ROW] } });
    await startRun(harness);
    harness.listMessages.mockRejectedValue(new Error("down"));

    await pushEvents(
      harness,
      runStarted(),
      toolRequested(),
      toolCompleted(),
      assistantMessage("Done", { messageId: SECOND }),
      runCompleted({ messageId: SECOND }),
    );
    await settle();

    expect(harness.result.current.status).toBe("completed");
    expect(harness.result.current.messages.flatMap((m) => m.toolCalls ?? [])).toEqual([
      expect.objectContaining({ status: "done", argumentsPreview: null }),
    ]);
  });

  it("renders a reopened conversation's tool round from the saved rows", async () => {
    const harness = setup({
      server: {
        messages: [
          USER_ROW,
          savedRound,
          savedResult,
          messageDto({ id: SECOND, role: "assistant", text: "Done" }),
        ],
      },
    });
    await settle();

    expect(harness.result.current.messages.map((m) => m.id)).toEqual([
      TEST_USER_MESSAGE_ID,
      TEST_ASSISTANT_MESSAGE_ID,
      SECOND,
    ]);
    expect(harness.result.current.messages[1]?.toolCalls?.[0]).toMatchObject({
      status: "done",
      resultPreview: HOSTILE,
    });
  });
});

describe("a run paused for approval", () => {
  it("stays attached and waiting when the stream says run_not_found after a restart", async () => {
    const harness = setup({ server: { runStatus: "awaiting_approval" } });
    await startRun(harness);
    harness.run.push(runStarted());
    await settle();

    harness.run.fail(apiError("run_not_found", 404));
    await settle();

    expect(harness.result.current.status).toBe("awaiting_approval");
    expect(harness.result.current.error).toBeNull();
    // Stop stays available: the run is still the conversation's active run.
    expect(harness.result.current.canSend).toBe(false);
    act(() => {
      harness.result.current.cancel();
    });
    expect(harness.cancelRun).toHaveBeenCalledWith(TEST_RUN_ID, expect.anything());
  });

  it("shows the waiting state after a reload while the run is paused (no events to replay)", async () => {
    const harness = setup({
      server: { activeRunId: TEST_RUN_ID, runStatus: "awaiting_approval" },
    });
    await settle();

    expect(harness.result.current.status).toBe("awaiting_approval");
    expect(harness.result.current.canSend).toBe(false);
  });

  it("approval.required then a closed stream with no terminal event does not read as failed", async () => {
    const harness = setup({ server: { runStatus: "awaiting_approval" } });
    await startRun(harness);
    harness.run.push(runStarted());
    harness.run.push(assistantMessage("Saving."));
    harness.run.push(toolRequested());
    harness.run.push(toolStarted());
    harness.run.push(approvalRequired());
    await settle();
    expect(harness.result.current.status).toBe("awaiting_approval");

    harness.run.end();
    await settle();

    expect(harness.result.current.status).not.toBe("failed");
    expect(harness.result.current.error).toBeNull();
  });
});
