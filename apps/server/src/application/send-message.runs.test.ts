import { EventBusError, RepositoryError } from "@anton/domain";
import { AuthError } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { SendMessageError } from "./chat-errors.js";
import type { ChatServiceWithIdle } from "./chat-service.js";
import {
  createManualTimeouts,
  defined,
  expectSingleTerminal,
  failingProvider,
  neverYieldingProvider,
  stallingScript,
  textScript,
  useChatHarness,
} from "./chat-test-harness.js";

const TEST_TIMEOUT_MS = 5_000;
const SECRET = "SECRET-marker-must-not-leak";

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

/** The only run of a conversation the test knows had a failed send. */
function onlyRunOf(harness: ReturnType<typeof createHarness>, conversationId: string) {
  const row = harness.db
    .prepare("SELECT id FROM runs WHERE conversation_id = ?")
    .all(conversationId) as { id: string }[];
  expect(row).toHaveLength(1);
  return defined(row[0]).id;
}

describe("run lifecycle of a completed answer", () => {
  it("walks received to completed with the reasons and links the messages", async () => {
    const harness = createHarness({ modelId: "model-x" });
    harness.provider.enqueue(textScript("Hel", "lo"));
    const conversationId = harness.createConversation();

    const { runId } = harness.service.sendMessage({ conversationId, text: "Hi" });
    await harness.waitForRun(runId);

    expect(harness.transitionsOf(runId)).toEqual([
      "- -> received (accepted)",
      "received -> context_building (input_stored)",
      "context_building -> model_running (request_sent)",
      "model_running -> completed (answer_complete)",
    ]);
    const [user, assistant] = harness.messagesOf(conversationId);
    expect(harness.runOf(runId)).toMatchObject({
      status: "completed",
      providerId: harness.provider.id,
      modelId: "model-x",
      userMessageId: user?.id,
      assistantMessageId: assistant?.id,
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2 },
      errorCode: null,
    });
    expect(harness.runOf(runId).completedAt).not.toBeNull();
  });

  it("stores no model when none is configured", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("x"));

    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "Hi",
    });
    await harness.waitForRun(runId);

    expect(harness.runOf(runId).modelId).toBeNull();
  });

  it("has the run and the message final before the terminal event is published", async () => {
    const seen: string[] = [];
    const harness = createHarness({
      onEvent: (event) => {
        if (event.type !== "run.completed") return;
        seen.push(defined(harness.storage.runs.get(event.runId) ?? undefined).status);
        seen.push(defined(harness.messagesOf(event.conversationId)[1]).status);
      },
    });
    harness.provider.enqueue(textScript("done"));

    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "Hi",
    });
    await harness.waitForRun(runId);

    expect(seen).toEqual(["completed", "complete"]);
  });
});

describe("run lifecycle of an unsuccessful answer", () => {
  it("fails the run with the provider error and its retryable flag", async () => {
    const harness = createHarness();
    harness.provider.enqueue([{ type: "error", error: new AuthError(SECRET) }]);

    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });
    await harness.waitForRun(runId);

    expect(harness.transitionsOf(runId).at(-1)).toBe("model_running -> failed (provider_error)");
    expect(harness.runOf(runId)).toMatchObject({
      status: "failed",
      errorCode: "auth",
      errorRetryable: false,
      finishReason: null,
      usage: null,
    });
    expect(harness.rawStoredText()).not.toContain(SECRET);
    expectSingleTerminal(harness.events, runId);
  });

  it("uses internal_error, not provider_error, when the failure is internal", async () => {
    const harness = createHarness({
      customProvider: failingProvider(new Error(SECRET), "abc"),
    });
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });
    await harness.waitForRun(runId);

    expect(harness.runOf(runId)).toMatchObject({ status: "failed", errorCode: "internal" });
    expect(harness.transitionsOf(runId).at(-1)).toBe("model_running -> failed (internal_error)");
  });

  it("cancels the run with the user_cancel reason", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "go",
    });
    await harness.waitUntil(() => harness.eventsOf(runId).length === 2);

    harness.service.cancelRun(runId);
    await harness.waitForRun(runId);

    expect(harness.transitionsOf(runId).at(-1)).toBe("model_running -> cancelled (user_cancel)");
    expect(harness.runOf(runId).status).toBe("cancelled");
  });

  it("cancels the run with the server_shutdown reason when the shutdown ends it", async () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a"));
    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "go",
    });
    await harness.waitUntil(() => harness.eventsOf(runId).length === 2);

    await harness.service.shutdown();

    expect(harness.transitionsOf(runId).at(-1)).toBe(
      "model_running -> cancelled (server_shutdown)",
    );
  });

  it(
    "fails the run with a retryable timeout and the deadline_exceeded reason",
    async () => {
      const timeouts = createManualTimeouts();
      const harness = createHarness({
        customProvider: neverYieldingProvider(),
        scheduleTimeout: timeouts.schedule,
      });
      const { runId } = harness.service.sendMessage({
        conversationId: harness.createConversation(),
        text: "go",
      });
      await harness.waitUntil(() => harness.streamOptions.length === 1);

      timeouts.fireAll();
      await harness.waitForRun(runId);

      expect(harness.transitionsOf(runId).at(-1)).toBe(
        "model_running -> failed (deadline_exceeded)",
      );
      expect(harness.runOf(runId)).toMatchObject({ errorCode: "timeout", errorRetryable: true });
    },
    TEST_TIMEOUT_MS,
  );

  it("fails the run with persist_failed when the final write of the answer throws", async () => {
    const harness = createHarness({
      repositoryFaults: {
        transitionStatus: (change) => {
          if (change.next === "complete") throw new RepositoryError("message_too_large");
        },
      },
    });
    harness.provider.enqueue(textScript("answer"));

    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });
    await harness.waitForRun(runId);

    expect(harness.transitionsOf(runId).at(-1)).toBe("model_running -> failed (persist_failed)");
    expect(harness.runOf(runId)).toMatchObject({ errorCode: "internal", errorRetryable: false });
    expectSingleTerminal(harness.events, runId);
    expect(await isIdle(harness.service)).toBe(true);
  });
});

describe("run state when the send is rejected after the run was stored", () => {
  it.each([
    [
      "storing the user message",
      {
        append: (input: { status: string }) => {
          failWhen(input.status === "complete");
        },
      },
      "received",
    ],
    [
      "moving to context_building",
      {
        transitionRun: (_id: string, change: { next: string }) => {
          failWhen(change.next === "context_building");
        },
      },
      "received",
    ],
    [
      "reading the history",
      {
        listRecent: () => {
          failWhen(true);
        },
      },
      "context_building",
    ],
    [
      "storing the placeholder",
      {
        append: (input: { status: string }) => {
          failWhen(input.status === "streaming");
        },
      },
      "context_building",
    ],
    [
      "moving to model_running",
      {
        transitionRun: (_id: string, change: { next: string }) => {
          failWhen(change.next === "model_running");
        },
      },
      "context_building",
    ],
  ])(
    "fails the run with persist_failed, frees the slot and rethrows when %s fails",
    async (_name, faults, failedFrom) => {
      const harness = createHarness({ repositoryFaults: faults });
      harness.provider.enqueue(textScript("ok"));
      const conversationId = harness.createConversation();

      expect(() => harness.service.sendMessage({ conversationId, text: "a" })).toThrow(
        RepositoryError,
      );

      const runId = onlyRunOf(harness, conversationId);
      expect(harness.transitionsOf(runId).at(-1)).toBe(`${failedFrom} -> failed (persist_failed)`);
      expect(harness.runOf(runId)).toMatchObject({ status: "failed", errorCode: "internal" });
      expect(harness.storage.runs.findActiveByConversation(conversationId)).toBeNull();
      expect(harness.events).toEqual([]);
      expect(harness.provider.requests).toHaveLength(0);
      expect(harness.messagesOf(conversationId).map((row) => row.status)).not.toContain(
        "streaming",
      );
      expect(await isIdle(harness.service)).toBe(true);
    },
  );

  it("leaves no run and frees the slot when the run cannot be stored", async () => {
    let failing = true;
    const harness = createHarness({
      repositoryFaults: {
        createRun: () => {
          if (failing) throw new RepositoryError("corrupt_row");
        },
      },
    });
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    expect(() => harness.service.sendMessage({ conversationId, text: "a" })).toThrow(
      RepositoryError,
    );

    expect(harness.messagesOf(conversationId)).toEqual([]);
    expect(await isIdle(harness.service)).toBe(true);
    failing = false;
    const { runId } = harness.service.sendMessage({ conversationId, text: "b" });
    await harness.waitForRun(runId);
    expect(harness.runOf(runId).status).toBe("completed");
  });

  it("fails the run with bus_refused when run.started is refused, and a retry succeeds", async () => {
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

    const refusedRunId = onlyRunOf(harness, conversationId);
    expect(harness.transitionsOf(refusedRunId)).toEqual([
      "- -> received (accepted)",
      "received -> context_building (input_stored)",
      "context_building -> model_running (request_sent)",
      "model_running -> failed (bus_refused)",
    ]);
    expect(harness.runOf(refusedRunId)).toMatchObject({
      errorCode: "unavailable",
      errorRetryable: true,
    });
    expect(await isIdle(harness.service)).toBe(true);
    refuse = false;
    const { runId } = harness.service.sendMessage({ conversationId, text: "b" });
    await harness.waitForRun(runId);
    expect(harness.runOf(runId).status).toBe("completed");
  });

  it("fails the run with bus_refused when the bus is closed at run start", () => {
    const harness = createHarness({
      publishFault: () => {
        throw new EventBusError("bus_closed");
      },
    });
    const conversationId = harness.createConversation();

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "a" }))).toBe(
      "shutting_down",
    );

    const runId = onlyRunOf(harness, conversationId);
    expect(harness.transitionsOf(runId).at(-1)).toBe("model_running -> failed (bus_refused)");
  });

  it("fails the run with internal_error when publishing run.started throws something else", () => {
    const harness = createHarness({
      publishFault: () => {
        throw new Error(SECRET);
      },
    });
    const conversationId = harness.createConversation();

    expect(() => harness.service.sendMessage({ conversationId, text: "a" })).toThrow(Error);

    const runId = onlyRunOf(harness, conversationId);
    expect(harness.transitionsOf(runId).at(-1)).toBe("model_running -> failed (internal_error)");
    expect(harness.logs.join("\n")).not.toContain(SECRET);
  });

  it("creates no run for a rejected input, an archived or an unknown conversation", () => {
    const harness = createHarness();
    const archived = harness.createConversation();
    harness.storage.conversations.setArchived(archived, true);

    expect(
      sendCode(() => harness.service.sendMessage({ conversationId: archived, text: "a" })),
    ).toBe("conversation_archived");
    expect(
      sendCode(() => harness.service.sendMessage({ conversationId: "conv_x", text: "a" })),
    ).toBe("conversation_not_found");
    expect(
      sendCode(() =>
        harness.service.sendMessage({ conversationId: harness.createConversation(), text: " " }),
      ),
    ).toBe("invalid_text");

    expect(harness.db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
  });
});

describe("a run left active by a failed terminal write", () => {
  function createStaleRunHarness(blockedTargets: string[]) {
    return createHarness({
      repositoryFaults: {
        transitionRun: (_id, change) => {
          if (blockedTargets.includes(change.next)) throw new RepositoryError("corrupt_row");
        },
      },
    });
  }

  it("still ends the stream with one terminal event and frees the slot", async () => {
    const harness = createStaleRunHarness(["completed"]);
    harness.provider.enqueue(textScript("answer"));

    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });
    await harness.waitForRun(runId);

    expectSingleTerminal(harness.events, runId);
    expect(harness.runOf(runId).status).toBe("model_running");
    expect(harness.logs.join("\n")).toContain("run terminal transition failed");
    expect(await isIdle(harness.service)).toBe(true);
  });

  it("retries the terminal run write once, so a single failure still ends the run", async () => {
    let failuresLeft = 1;
    const attempts: string[] = [];
    const harness = createHarness({
      repositoryFaults: {
        transitionRun: (_id, change) => {
          if (change.next !== "completed") return;
          attempts.push(change.next);
          if (failuresLeft > 0) {
            failuresLeft -= 1;
            throw new RepositoryError("corrupt_row");
          }
        },
      },
    });
    harness.provider.enqueue(textScript("answer"));

    const { runId } = harness.service.sendMessage({
      conversationId: harness.createConversation(),
      text: "a",
    });
    await harness.waitForRun(runId);

    expect(attempts).toHaveLength(2);
    expect(harness.runOf(runId).status).toBe("completed");
    expect(harness.transitionsOf(runId).at(-1)).toBe(
      "model_running -> completed (answer_complete)",
    );
    expectSingleTerminal(harness.events, runId);
    expect(harness.logs.join("\n")).not.toContain("run terminal transition failed");
    expect(await isIdle(harness.service)).toBe(true);
  });

  it.each(["failed", "cancelled"] as const)(
    "retries the %s run write once and logs ids and codes only when both attempts fail",
    async (kind) => {
      const attempts: string[] = [];
      const harness = createHarness({
        repositoryFaults: {
          transitionRun: (_id, change) => {
            if (change.next !== kind) return;
            attempts.push(change.next);
            throw new RepositoryError("corrupt_row", SECRET);
          },
        },
      });
      harness.provider.enqueue(
        kind === "failed" ? [{ type: "error", error: new AuthError(SECRET) }] : stallingScript("a"),
      );
      const conversationId = harness.createConversation();

      const { runId } = harness.service.sendMessage({ conversationId, text: "a" });
      if (kind === "cancelled") {
        await harness.waitUntil(() => harness.eventsOf(runId).length === 2);
        harness.service.cancelRun(runId);
      }
      await harness.waitForRun(runId);

      expect(attempts).toHaveLength(2);
      expect(harness.runOf(runId).status).toBe("model_running");
      expectSingleTerminal(harness.events, runId);
      const logged = harness.logs.join("\n");
      expect(logged).toContain("run terminal transition failed");
      expect(logged).not.toContain(SECRET);
      expect(await isIdle(harness.service)).toBe(true);
    },
  );

  it("interrupts the orphan with orphaned_active_run and accepts the next send", async () => {
    const blocked = ["completed"];
    const harness = createStaleRunHarness(blocked);
    harness.provider.enqueue(textScript("first")).enqueue(textScript("second"));
    const conversationId = harness.createConversation();
    const first = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(first.runId);
    blocked.length = 0;

    const second = harness.service.sendMessage({ conversationId, text: "b" });
    await harness.waitForRun(second.runId);

    expect(harness.transitionsOf(first.runId).at(-1)).toBe(
      "model_running -> interrupted (orphaned_active_run)",
    );
    expect(harness.runOf(second.runId).status).toBe("completed");
    expect(harness.storage.runs.findActiveByConversation(conversationId)).toBeNull();
  });

  it("answers conversation_busy when the orphan cannot be interrupted", async () => {
    const blocked = ["completed"];
    const harness = createStaleRunHarness(blocked);
    harness.provider.enqueue(textScript("first"));
    const conversationId = harness.createConversation();
    const first = harness.service.sendMessage({ conversationId, text: "a" });
    await harness.waitForRun(first.runId);
    blocked.push("interrupted");

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "b" }))).toBe(
      "conversation_busy",
    );

    expect(harness.runOf(first.runId).status).toBe("model_running");
    expect(harness.messagesOf(conversationId)).toHaveLength(2);
    expect(await isIdle(harness.service)).toBe(true);
  });

  it("never interrupts a run that is really active", () => {
    const harness = createHarness();
    harness.provider.enqueue(stallingScript("a"));
    const conversationId = harness.createConversation();
    const { runId } = harness.service.sendMessage({ conversationId, text: "go" });

    expect(sendCode(() => harness.service.sendMessage({ conversationId, text: "b" }))).toBe(
      "conversation_busy",
    );

    expect(harness.runOf(runId).status).toBe("model_running");
    expect(harness.db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 1 });
  });
});

function failWhen(condition: boolean): void {
  if (condition) throw new RepositoryError("corrupt_row");
}
