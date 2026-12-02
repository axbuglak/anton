import { getEventListeners } from "node:events";
import { EventBusError, RepositoryError } from "@anton/domain";
import type { AntonEvent } from "@anton/domain";
import { AuthError, ProviderError, UnavailableError } from "@anton/model-providers";
import { SAFE_RUN_ERROR_MESSAGES, safeRunError } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { SendMessageError } from "./chat-errors.js";
import { MAX_RUN_DURATION_MS } from "./chat-limits.js";
import type { ChatServiceWithIdle } from "./chat-service.js";
import {
  createManualTimeouts,
  defined,
  expectRunEnded,
  expectSingleTerminal,
  failingProvider,
  findEvent,
  neverYieldingProvider,
  signalIgnoringProvider,
  stallingScript,
  storedText,
  textScript,
  useChatHarness,
} from "./chat-test-harness.js";

const SECRET = "SECRET-marker-must-not-leak";
const MIXED_RUN_COUNT = 100;
const TEST_TIMEOUT_MS = 5_000;

/** A provider error whose kind this build does not know, like one from a newer adapter. */
class FutureKindError extends ProviderError {
  readonly kind = "future-kind" as never;
  readonly retryable = true;
}

const createHarness = useChatHarness();

function sendCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof SendMessageError) return error.code;
    throw error;
  }
  throw new Error("expected SendMessageError");
}

async function isIdle(service: ChatServiceWithIdle): Promise<boolean> {
  const pending = Symbol("pending");
  const winner = await Promise.race([
    service.whenIdle(),
    new Promise<symbol>((resolve) => {
      setImmediate(() => {
        resolve(pending);
      });
    }),
  ]);
  return winner !== pending;
}

function deltaCount(events: readonly AntonEvent[]): number {
  return events.filter((event) => event.type === "assistant.delta").length;
}

describe("provider failures", () => {
  it("keeps the partial text, publishes only a safe error and leaks nothing", async () => {
    const harness = createHarness();
    harness.provider.enqueue([
      { type: "text-delta", text: "partial" },
      { type: "error", error: new UnavailableError(SECRET, { cause: new Error(SECRET) }) },
    ]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(events.map((event) => event.type)).toEqual([
      "run.started",
      "assistant.delta",
      "run.failed",
    ]);
    const { payload } = findEvent(events, "run.failed");
    expect(payload.error).toEqual(safeRunError("unavailable", true));
    expect(Object.values(SAFE_RUN_ERROR_MESSAGES)).toContain(payload.error.message);
    const assistant = harness.messagesOf(conversationId)[1];
    expect(assistant?.status).toBe("failed");
    expect(storedText(defined(assistant))).toBe("partial");
    expect(payload.messageId).toBe(assistant?.id);
    expect(JSON.stringify(harness.events)).not.toContain(SECRET);
    expect(harness.rawStoredText()).not.toContain(SECRET);
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });

  it("fails before the first delta with an empty failed message", async () => {
    const harness = createHarness();
    harness.provider.enqueue([{ type: "error", error: new AuthError(SECRET) }]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(deltaCount(events)).toBe(0);
    expect(findEvent(events, "run.failed").payload.error).toEqual(safeRunError("auth", false));
    const assistant = harness.messagesOf(conversationId)[1];
    expect(assistant?.status).toBe("failed");
    expect(storedText(defined(assistant))).toBe("");
  });

  it("maps a stream that throws a plain error to internal without logging its text", async () => {
    const harness = createHarness({
      customProvider: failingProvider(new Error(SECRET, { cause: new Error(SECRET) }), "abc"),
    });
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error).toEqual(safeRunError("internal", false));
    expect(storedText(defined(harness.messagesOf(conversationId)[1]))).toBe("abc");
    expect(JSON.stringify(harness.events)).not.toContain(SECRET);
    expect(harness.rawStoredText()).not.toContain(SECRET);
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });

  it("never leaks a secret that is only a property name or inside the stack of the error", async () => {
    const error = new UnavailableError("plain message");
    Object.defineProperty(error, SECRET, { value: "x", enumerable: true });
    error.stack = `UnavailableError: plain\n    at ${SECRET} (file.js:1:1)`;
    const harness = createHarness();
    harness.provider.enqueue([
      { type: "text-delta", text: "p" },
      { type: "error", error },
    ]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(findEvent(harness.eventsOf(runId), "run.failed").payload.error).toEqual(
      safeRunError("unavailable", true),
    );
    expect(JSON.stringify(harness.events)).not.toContain(SECRET);
    expect(harness.rawStoredText()).not.toContain(SECRET);
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });

  it("never leaks a secret that is the property name or stack of a thrown plain error", async () => {
    const error = new Error("plain");
    Object.defineProperty(error, SECRET, { value: "x", enumerable: true });
    error.stack = `Error: plain\n    at ${SECRET} (file.js:1:1)`;
    const harness = createHarness({ customProvider: failingProvider(error, "abc") });
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(JSON.stringify(harness.events)).not.toContain(SECRET);
    expect(harness.rawStoredText()).not.toContain(SECRET);
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });

  it("fails with internal on a provider error kind this build does not know", async () => {
    const harness = createHarness();
    harness.provider.enqueue([{ type: "error", error: new FutureKindError(SECRET) }]);
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error).toEqual(safeRunError("internal", false));
    expectRunEnded(harness.bus, runId);
  });

  it("does not log prompt or answer text on a successful run", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript(`answer ${SECRET}`));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: `prompt ${SECRET}` });
    await harness.waitForRun(runId);

    expect(harness.logs.length).toBeGreaterThan(0);
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });
});

describe("cancellation", () => {
  it("reports the active run of a conversation until it settles", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a"));
    const conversationId = harness.createConversation();
    expect(harness.service.activeRunId(conversationId)).toBeNull();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 1);

    expect(harness.service.activeRunId(conversationId)).toBe(runId);
    harness.service.cancelRun(runId);
    expect(harness.service.activeRunId(conversationId)).toBe(runId);
    await harness.waitForRun(runId);

    expect(harness.service.activeRunId(conversationId)).toBeNull();
  });

  it("stops the run, keeps the partial text and aborts the provider", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a", "b"));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 2);

    expect(harness.service.cancelRun(runId)).toEqual({ outcome: "cancel_requested" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(events.at(-1)?.type).toBe("run.cancelled");
    expect(deltaCount(events)).toBe(2);
    expect(events.some((event) => event.type === "assistant.message")).toBe(false);
    const assistant = harness.messagesOf(conversationId)[1];
    expect(assistant?.status).toBe("cancelled");
    expect(storedText(defined(assistant))).toBe("ab");
    expect(findEvent(events, "run.cancelled").payload.messageId).toBe(assistant?.id);
    expect(harness.streamOptions[0]?.signal?.aborted).toBe(true);
    expect(harness.streamOptions[0]?.requestId).toBe(runId);
  });

  it("frees the slot before a client that reacts to run.cancelled can send again", async () => {
    const reactions: string[] = [];
    let secondRunId: string | undefined;
    let react: (event: AntonEvent) => void = () => undefined;
    const harness = createHarness({
      onEvent: (event) => {
        react(event);
      },
    });
    harness.provider.enqueue(stallingScript("a")).enqueue(textScript("again"));
    const conversationId = harness.createConversation();
    react = (event) => {
      if (event.type !== "run.cancelled") return;
      // A real client reacts after the event leaves the process, so not on the publisher's stack.
      queueMicrotask(() => {
        try {
          secondRunId = harness.service.sendMessage({ conversationId, text: "next" }).runId;
          reactions.push("sent");
        } catch (error) {
          reactions.push(error instanceof SendMessageError ? error.code : "unexpected");
        }
      });
    };
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 1);

    harness.service.cancelRun(runId);
    await harness.waitUntil(() => reactions.length > 0);

    expect(reactions).toEqual(["sent"]);
    await harness.waitForRun(defined(secondRunId));
    expectSingleTerminal(harness.events, defined(secondRunId));
  });

  it("answers not_active after completion", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("done"));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(harness.service.cancelRun(runId)).toEqual({ outcome: "not_active" });

    expect(harness.messagesOf(conversationId)[1]?.status).toBe("complete");
    expectSingleTerminal(harness.events, runId);
  });

  it("answers not_active for an unknown run id", () => {
    const harness = createHarness();

    expect(harness.service.cancelRun("run_unknown")).toEqual({ outcome: "not_active" });
    expect(harness.service.cancelRun("")).toEqual({ outcome: "not_active" });
  });

  it("is idempotent when cancelled twice", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a"));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 1);

    const first = harness.service.cancelRun(runId);
    const second = harness.service.cancelRun(runId);
    await harness.waitForRun(runId);

    expect([first.outcome, second.outcome]).toEqual(["cancel_requested", "cancel_requested"]);
    expect(expectSingleTerminal(harness.events, runId).at(-1)?.type).toBe("run.cancelled");
  });

  it("cancels even when the done event is already queued behind the abort", async () => {
    let runId = "";
    let cancelled = false;
    const harness = createHarness({
      customProvider: signalIgnoringProvider([
        { type: "text-delta", text: "a" },
        { type: "done", finishReason: "stop" },
      ]),
      onEvent: (event) => {
        if (event.type === "run.started") runId = event.runId;
        if (event.type === "assistant.delta" && !cancelled) {
          cancelled = true;
          harness.service.cancelRun(runId);
        }
      },
    });
    const conversationId = harness.createConversation();

    harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(events.map((event) => event.type)).toEqual([
      "run.started",
      "assistant.delta",
      "run.cancelled",
    ]);
    const assistant = harness.messagesOf(conversationId)[1];
    expect(assistant?.status).toBe("cancelled");
    expect(storedText(defined(assistant))).toBe("a");
  });

  it("cancels a run that ends with an error event after the abort", async () => {
    const harness = createHarness();
    harness.provider.enqueue([{ type: "stall" }]);
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() => harness.streamOptions.length === 1);

    harness.service.cancelRun(runId);
    await harness.waitForRun(runId);

    expect(expectSingleTerminal(harness.events, runId).at(-1)?.type).toBe("run.cancelled");
    expect(harness.messagesOf(conversationId)[1]?.status).toBe("cancelled");
  });
});

describe("a provider that ignores the abort", () => {
  it(
    "cancels promptly when next() never resolves, and closes the iterator in the background",
    async () => {
      const provider = neverYieldingProvider();
      const harness = createHarness({ customProvider: provider });
      const conversationId = harness.createConversation();
      const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
      await harness.waitUntil(() => harness.streamOptions.length === 1);

      harness.service.cancelRun(runId);
      await harness.waitForRun(runId);

      expect(expectSingleTerminal(harness.events, runId).at(-1)?.type).toBe("run.cancelled");
      expect(harness.messagesOf(conversationId)[1]?.status).toBe("cancelled");
      expect(await isIdle(harness.service)).toBe(true);
      await harness.waitUntil(() => provider.returnCalls() === 1);
      expectRunEnded(harness.bus, runId);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "resolves shutdown and frees the slot",
    async () => {
      const harness = createHarness({ customProvider: neverYieldingProvider() });
      const conversationId = harness.createConversation();
      const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
      await harness.waitUntil(() => harness.streamOptions.length === 1);

      await harness.service.shutdown();

      expect(expectSingleTerminal(harness.events, runId).at(-1)?.type).toBe("run.cancelled");
      expect(await isIdle(harness.service)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "does not leave an abort listener behind after a normal run",
    async () => {
      const harness = createHarness();
      harness.provider.enqueue(textScript("ok"));
      const conversationId = harness.createConversation();

      const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
      await harness.waitForRun(runId);

      const signal = defined(harness.streamOptions[0]?.signal);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("total run deadline", () => {
  it(
    "fails with a retryable timeout when the provider never answers",
    async () => {
      const timeouts = createManualTimeouts();
      const harness = createHarness({
        customProvider: neverYieldingProvider(),
        scheduleTimeout: timeouts.schedule,
      });
      const conversationId = harness.createConversation();
      const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
      await harness.waitUntil(() => harness.streamOptions.length === 1);
      expect(timeouts.delays).toEqual([MAX_RUN_DURATION_MS]);

      timeouts.fireAll();
      await harness.waitForRun(runId);

      const events = expectSingleTerminal(harness.events, runId);
      expect(findEvent(events, "run.failed").payload.error).toEqual(safeRunError("timeout", true));
      expect(harness.messagesOf(conversationId)[1]?.status).toBe("failed");
      expect(timeouts.pending()).toBe(0);
      expect(await isIdle(harness.service)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps the partial text when the deadline fires on a stalled stream",
    async () => {
      const timeouts = createManualTimeouts();
      const harness = createHarness({ scheduleTimeout: timeouts.schedule });
      harness.provider.enqueue(stallingScript("part"));
      const conversationId = harness.createConversation();
      const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
      await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 1);

      timeouts.fireAll();
      await harness.waitForRun(runId);

      expect(
        findEvent(expectSingleTerminal(harness.events, runId), "run.failed").payload.error.code,
      ).toBe("timeout");
      expect(storedText(defined(harness.messagesOf(conversationId)[1]))).toBe("part");
    },
    TEST_TIMEOUT_MS,
  );

  it.each([
    ["completes", () => textScript("ok")],
    ["fails", () => [{ type: "error", error: new AuthError("x") } as const]],
  ])(
    "cancels the timer when the run %s",
    async (_name, script) => {
      const timeouts = createManualTimeouts();
      const harness = createHarness({ scheduleTimeout: timeouts.schedule });
      harness.provider.enqueue(script());
      const { runId } = harness.service.sendMessage({
        conversationId: harness.createConversation(),
        text: "go",
      });

      await harness.waitForRun(runId);

      expect(timeouts.delays).toHaveLength(1);
      expect(timeouts.pending()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "cancels the timer when the user cancels",
    async () => {
      const timeouts = createManualTimeouts();
      const harness = createHarness({ scheduleTimeout: timeouts.schedule });
      harness.provider.enqueue(stallingScript("a"));
      const { runId } = harness.service.sendMessage({
        conversationId: harness.createConversation(),
        text: "go",
      });
      await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 1);

      harness.service.cancelRun(runId);
      await harness.waitForRun(runId);

      expect(expectSingleTerminal(harness.events, runId).at(-1)?.type).toBe("run.cancelled");
      expect(timeouts.pending()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("the terminal event is always published", () => {
  it("falls back to run.failed when the bus refuses the completion as invalid", async () => {
    const harness = createHarness({
      publishFault: (input) => {
        if (input.type === "run.completed") throw new EventBusError("invalid_event");
      },
    });
    harness.provider.enqueue(textScript("answer"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });

    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    const failure = findEvent(events, "run.failed");
    expect(failure.payload.error).toEqual(safeRunError("internal", false));
    expect(failure.payload.messageId).not.toBeNull();
    expect(harness.logs.join("\n")).toContain("invalid_event");
    expectRunEnded(harness.bus, runId);
  });

  it("falls back to run.failed when the bus refuses a failure as invalid", async () => {
    const harness = createHarness({
      publishFault: (input) => {
        if (input.type === "run.failed" && input.payload.error.code !== "internal") {
          throw new EventBusError("invalid_event");
        }
      },
    });
    harness.provider.enqueue([{ type: "error", error: new AuthError("x") }]);
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });

    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(findEvent(events, "run.failed").payload.error.code).toBe("internal");
    expectRunEnded(harness.bus, runId);
  });

  it("logs and still frees the slot when even the fallback is refused", async () => {
    const harness = createHarness({
      publishFault: (input) => {
        if (input.type !== "run.started" && input.type !== "assistant.delta") {
          throw new EventBusError("invalid_event");
        }
      },
    });
    harness.provider.enqueue(textScript("answer"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });

    await harness.service.whenIdle();

    expect(harness.eventsOf(runId).map((event) => event.type)).toEqual([
      "run.started",
      "assistant.delta",
    ]);
    expect(harness.logs.join("\n")).toContain("terminal publish failed");
    expect(harness.unhandledRejections).toEqual([]);
  });
});

describe("storage and bus faults", () => {
  it("fails the run with internal when the final write of an answer throws", async () => {
    const harness = createHarness({
      repositoryFaults: {
        transitionStatus: (change) => {
          if (change.next === "complete") throw new RepositoryError("message_too_large");
        },
      },
    });
    harness.provider.enqueue(textScript("answer"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    const events = expectSingleTerminal(harness.events, runId);
    expect(events.at(-1)?.type).toBe("run.failed");
    expect(findEvent(events, "run.failed").payload.error).toEqual(safeRunError("internal", false));
    expect(events.some((event) => event.type === "assistant.message")).toBe(false);
    const assistant = harness.messagesOf(conversationId)[1];
    expect(assistant?.status).toBe("failed");
    expect(storedText(defined(assistant))).toBe("answer");
    expect(await isIdle(harness.service)).toBe(true);
  });

  it("still publishes the terminal event and frees the slot when no status write works", async () => {
    const harness = createHarness({
      repositoryFaults: {
        transitionStatus: () => {
          throw new RepositoryError("corrupt_row");
        },
      },
    });
    harness.provider.enqueue(textScript("answer"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(runId);

    expect(
      findEvent(expectSingleTerminal(harness.events, runId), "run.failed").payload.error.code,
    ).toBe("internal");
    // Nothing could be written, so the row is left for startup recovery.
    expect(harness.messagesOf(conversationId)[1]?.status).toBe("streaming");
    expect(await isIdle(harness.service)).toBe(true);
    expect(harness.logs.join("\n")).toContain("corrupt_row");
  });

  it("throws and frees the slot when reading the history fails, leaving only the user message", async () => {
    let failing = true;
    const harness = createHarness({
      repositoryFaults: {
        listRecent: () => {
          if (failing) throw new RepositoryError("corrupt_row");
        },
      },
    });
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    expect(() => harness.service.sendMessage({ conversationId, text: "a" })).toThrow(
      RepositoryError,
    );

    const rows = harness.messagesOf(conversationId);
    expect(rows.map((row) => [row.message.role, row.status])).toEqual([["user", "complete"]]);
    expect(harness.events).toEqual([]);
    expect(await isIdle(harness.service)).toBe(true);
    failing = false;
    const { runId } = harness.service.sendMessage({ conversationId, text: "b" });
    await harness.waitForRun(runId);
    expect(harness.messagesOf(conversationId).map(storedText)).toEqual(["a", "b", "ok"]);
  });

  it("throws and frees the slot when the placeholder cannot be written", async () => {
    let failing = true;
    const harness = createHarness({
      repositoryFaults: {
        append: (input) => {
          if (failing && input.status === "streaming") throw new RepositoryError("invalid_message");
        },
      },
    });
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    expect(() => harness.service.sendMessage({ conversationId, text: "a" })).toThrow(
      RepositoryError,
    );

    expect(harness.messagesOf(conversationId).map((row) => row.status)).toEqual(["complete"]);
    expect(harness.events).toEqual([]);
    expect(await isIdle(harness.service)).toBe(true);
    failing = false;
    const { runId } = harness.service.sendMessage({ conversationId, text: "b" });
    await harness.waitForRun(runId);
  });

  it("fails the placeholder and reports capacity when run.started is refused with run_limit", async () => {
    let refuse = true;
    const harness = createHarness({
      publishFault: (input) => {
        if (refuse && input.type === "run.started") throw new EventBusError("run_limit");
      },
    });
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "a" }))).toBe(
      "capacity_exceeded",
    );

    expect(harness.messagesOf(conversationId).map((row) => [row.message.role, row.status])).toEqual(
      [
        ["user", "complete"],
        ["assistant", "failed"],
      ],
    );
    expect(harness.provider.requests).toHaveLength(0);
    expect(await isIdle(harness.service)).toBe(true);
    refuse = false;
    const { runId } = harness.service.sendMessage({ conversationId, text: "b" });
    await harness.waitForRun(runId);
  });

  it("reports shutting_down when the bus is closed at run start", () => {
    const harness = createHarness({
      publishFault: () => {
        throw new EventBusError("bus_closed");
      },
    });
    const conversationId = harness.createConversation();

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "a" }))).toBe(
      "shutting_down",
    );
  });

  it("logs a refused terminal publish and neither rejects nor holds the slot", async () => {
    const harness = createHarness({
      publishFault: (input) => {
        if (input.type !== "run.started") throw new EventBusError("bus_closed");
      },
    });
    harness.provider.enqueue(textScript("answer"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.service.whenIdle();

    expect(harness.eventsOf(runId).map((event) => event.type)).toEqual(["run.started"]);
    expect(harness.messagesOf(conversationId)[1]?.status).toBe("failed");
    expect(harness.logs.join("\n")).toContain("terminal publish failed");
    expect(harness.logs.join("\n")).toContain("bus_closed");
    expect(harness.unhandledRejections).toEqual([]);
  });
});

describe("shutdown", () => {
  it("cancels a stalled run through the normal path and rejects later sends", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a"));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
    await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 1);

    await harness.service.shutdown();

    expect(expectSingleTerminal(harness.events, runId).at(-1)?.type).toBe("run.cancelled");
    const assistant = harness.messagesOf(conversationId)[1];
    expect(assistant?.status).toBe("cancelled");
    expect(storedText(defined(assistant))).toBe("a");
    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "x" }))).toBe(
      "shutting_down",
    );
    expect(harness.service.cancelRun(runId)).toEqual({ outcome: "not_active" });
  });

  it("resolves at once when nothing is running", async () => {
    const harness = createHarness();

    await harness.service.shutdown();
    await harness.service.shutdown();
  });
});

describe("repeated mixed runs", () => {
  it("leaves no active run behind and exactly one terminal event each", async () => {
    const harness = createHarness();
    const outcomes: string[] = [];

    for (let index = 0; index < MIXED_RUN_COUNT; index += 1) {
      const conversationId = harness.createConversation();
      const kind = index % 4;
      if (kind === 0) harness.provider.enqueue(textScript("ok"));
      if (kind === 1) {
        harness.provider.enqueue([
          { type: "text-delta", text: "p" },
          { type: "error", error: new UnavailableError(SECRET) },
        ]);
      }
      if (kind === 2) harness.provider.enqueue(stallingScript("s"));
      // kind 3 has no script, so the provider throws on the first read.

      const { runId } = harness.service.sendMessage({ conversationId, text: "go" });
      if (kind === 2) {
        await harness.waitUntil(() => deltaCount(harness.eventsOf(runId)) === 1);
        harness.service.cancelRun(runId);
      }
      await harness.waitForRun(runId);

      const events = expectSingleTerminal(harness.events, runId);
      outcomes.push(events.at(-1)?.type ?? "none");
      expect(await isIdle(harness.service)).toBe(true);
      expect(harness.messagesOf(conversationId).every((row) => row.status !== "streaming")).toBe(
        true,
      );
    }

    expect(new Set(outcomes)).toEqual(new Set(["run.completed", "run.failed", "run.cancelled"]));
    expect(outcomes).toHaveLength(MIXED_RUN_COUNT);
  });
});
