import { createRealScheduler, createToolExecutor } from "@anton/agent-runtime";
import { createTestPolicy } from "../policy/test-policy.test-support.js";
import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { Message, StoredMessage, ToolCall } from "@anton/domain";
import { IbmGatewayProvider } from "@anton/model-providers";
import type { FakeScript, HttpClient, ModelRequest } from "@anton/model-providers";
import { createToolRegistry, defineTool } from "@anton/tool-registry";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TEST_SYSTEM_PROMPT } from "./chat-defaults.test-support.js";
import { HISTORY_READ_ROWS } from "./chat-limits.js";
import { defined, storedText, textScript, useChatHarness } from "./chat-test-harness.js";
import type { ChatHarness, ChatHarnessOptions, ToolStackParts } from "./chat-test-harness.js";

// Real SQLite repositories, real loop, real executor and the real context builder. Only the
// model (a scripted fake) is scripted. These cover what prepareRun adds in P3-05.

const TEST_TIMEOUT_MS = 10_000;
const ECHO = "test.echo";
const SENTINEL_HISTORY_TEXT = "HISTORY-SENTINEL-the-dentist-on-friday";
// Built from parts so no key-shaped literal sits in the source.
const FAKE_KEY = "sk-" + "a".repeat(30);
const CONFIGURED_LITERAL = "configured-literal-" + "z".repeat(12);
const REDACTED = "[REDACTED]";

const createHarness = useChatHarness();

function buildToolStack(parts: ToolStackParts, resultBody: string = "plain result") {
  const registry = createToolRegistry();
  registry.register(
    defineTool({
      id: ECHO,
      description: "Echoes the text.",
      input: z.strictObject({ text: z.string() }),
      timeoutMs: 5_000,
      permissions: [],
      risk: "low",
      execute: (input) => Promise.resolve({ echoed: input.text, body: resultBody }),
    }),
  );
  const executor = createToolExecutor({
    catalog: registry,
    executions: parts.repositories.toolExecutions,
    policy: createTestPolicy(),
    clock: parts.clock,
    ids: parts.ids,
    logger: parts.logger,
    scheduler: createRealScheduler(),
  });
  return { catalog: registry, executor };
}

function withTools(extra: ChatHarnessOptions = {}, resultBody?: string): ChatHarnessOptions {
  return { toolStack: (parts) => buildToolStack(parts, resultBody), ...extra };
}

function toolCall(args: Record<string, string> = { text: "a" }, id = "call_1"): ToolCall {
  return { id, name: ECHO, arguments: args };
}

function toolCallsScript(calls: readonly ToolCall[]): FakeScript {
  return [
    ...calls.map((call) => ({ type: "tool-call-complete", toolCall: call }) as const),
    { type: "usage", usage: { inputTokens: 10, outputTokens: 4 } },
    { type: "done", finishReason: "tool_calls" },
  ];
}

async function send(harness: ChatHarness, conversationId: string, text: string) {
  const { runId } = harness.service.sendMessage({ conversationId, text });
  await harness.waitForRun(runId);
  return runId;
}

function roles(request: ModelRequest): string[] {
  return request.messages.map((message) => message.role);
}

function allText(request: ModelRequest): string {
  return JSON.stringify(request);
}

function appendRow(
  harness: ChatHarness,
  conversationId: string,
  message: Message,
  status: StoredMessage["status"] = "complete",
): StoredMessage {
  return harness.storage.messages.append({ conversationId, message, status });
}

describe("tool exchanges of earlier turns", { timeout: TEST_TIMEOUT_MS }, () => {
  async function conversationWithToolTurn(harness: ChatHarness): Promise<string> {
    harness.provider.enqueue(toolCallsScript([toolCall()])).enqueue(textScript("The answer."));
    const conversationId = harness.createConversation();
    await send(harness, conversationId, "First question");
    return conversationId;
  }

  it("re-sends the assistant tool-call message and its tool message when tools are offered", async () => {
    const harness = createHarness(withTools());
    const conversationId = await conversationWithToolTurn(harness);
    harness.provider.enqueue(textScript("Second."));

    await send(harness, conversationId, "Next question");

    const request = defined(harness.provider.requests.at(-1));
    expect(roles(request)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
    expect(request.tools?.map((tool) => tool.name)).toEqual([ECHO]);
  });

  it("sends neither when no tools are offered", async () => {
    const withToolHarness = createHarness(withTools());
    const conversationId = await conversationWithToolTurn(withToolHarness);
    // Same stored transcript, but this service offers nothing.
    const bare = createHarness();
    const bareConversation = bare.createConversation();
    for (const row of withToolHarness.messagesOf(conversationId)) {
      appendRow(bare, bareConversation, row.message, row.status);
    }
    bare.provider.enqueue(textScript("Second."));

    await send(bare, bareConversation, "Next question");

    const request = defined(bare.provider.requests.at(-1));
    expect(roles(request)).toEqual(["system", "user", "assistant", "user"]);
    expect(request).not.toHaveProperty("tools");
  });

  it("drops an exchange that has fewer tool rows than calls", async () => {
    const harness = createHarness(withTools());
    const conversationId = harness.createConversation();
    appendRow(harness, conversationId, userMessage("Old question"));
    appendRow(
      harness,
      conversationId,
      assistantMessage("", [toolCall({ text: "a" }, "call_a"), toolCall({ text: "b" }, "call_b")]),
    );
    appendRow(harness, conversationId, toolResultMessage("call_a", "only one result"));
    appendRow(harness, conversationId, assistantMessage("Old answer."));
    harness.provider.enqueue(textScript("ok"));

    await send(harness, conversationId, "New question");

    const request = defined(harness.provider.requests.at(0));
    expect(roles(request)).toEqual(["system", "user", "assistant", "user"]);
    expect(allText(request)).not.toContain("call_a");
    expect(allText(request)).not.toContain("only one result");
    expect(harness.logs.find((line) => line.includes("Context built."))).toContain(
      '"incompleteExchangesDropped":1',
    );
  });
});

describe("secret redaction on the way out", { timeout: TEST_TIMEOUT_MS }, () => {
  it("masks a key in the user message, a stored earlier message and a tool result, and keeps the stored rows", async () => {
    const harness = createHarness(withTools({}, `body with ${FAKE_KEY} inside`));
    const conversationId = harness.createConversation();
    appendRow(harness, conversationId, userMessage(`earlier ${FAKE_KEY} question`));
    appendRow(harness, conversationId, assistantMessage(`earlier ${FAKE_KEY} answer`));
    harness.provider.enqueue(toolCallsScript([toolCall()])).enqueue(textScript("Done."));

    await send(harness, conversationId, `now ${FAKE_KEY} please`);

    expect(harness.provider.requests).toHaveLength(2);
    for (const request of harness.provider.requests) {
      expect(allText(request)).not.toContain(FAKE_KEY);
      expect(allText(request)).toContain(REDACTED);
    }
    // Round 2 carries the tool frame: its structure is intact around the mask.
    const toolMessage = harness.provider.requests[1]?.messages.find(
      (message) => message.role === "tool",
    );
    expect(toolMessage?.role === "tool" ? toolMessage.content : "").toContain("<anton:tool-result");
    // Stored rows are not rewritten.
    const stored = harness.messagesOf(conversationId).map(storedText).join("\n");
    expect(stored).toContain(FAKE_KEY);
    expect(harness.rawStoredText()).toContain(FAKE_KEY);
  });

  it("masks a configured literal the same way", async () => {
    const harness = createHarness({ redactionLiterals: [CONFIGURED_LITERAL] });
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();

    await send(harness, conversationId, `my secret is ${CONFIGURED_LITERAL}`);

    const request = defined(harness.provider.requests[0]);
    expect(allText(request)).not.toContain(CONFIGURED_LITERAL);
    expect(allText(request)).toContain(REDACTED);
  });

  it("masks a key that sits in a tool-call argument of a re-sent exchange", async () => {
    const harness = createHarness(withTools());
    const conversationId = harness.createConversation();
    appendRow(harness, conversationId, userMessage("Old question"));
    appendRow(harness, conversationId, assistantMessage("", [toolCall({ text: FAKE_KEY })]));
    appendRow(harness, conversationId, toolResultMessage("call_1", "fine"));
    appendRow(harness, conversationId, assistantMessage("Old answer."));
    harness.provider.enqueue(textScript("ok"));

    await send(harness, conversationId, "New question");

    const request = defined(harness.provider.requests[0]);
    expect(roles(request)).toContain("tool");
    expect(allText(request)).not.toContain(FAKE_KEY);
  });
});

describe("the context log line", () => {
  it("holds counts and the version id only, never history text or ids", async () => {
    const harness = createHarness(withTools());
    const conversationId = harness.createConversation();
    appendRow(harness, conversationId, userMessage(SENTINEL_HISTORY_TEXT));
    appendRow(harness, conversationId, assistantMessage(`${SENTINEL_HISTORY_TEXT} answer`));
    harness.provider.enqueue(textScript("ok"));

    const runId = await send(harness, conversationId, "New question");

    const lines = harness.logs.filter((line) => line.includes("Context built."));
    expect(lines).toHaveLength(1);
    const fields = JSON.parse(defined(lines[0])) as Record<string, unknown>;
    expect(Object.keys(fields).sort()).toEqual(
      [
        "budgetTokens",
        "estimatedInputTokens",
        "incompleteExchangesDropped",
        "level",
        "message",
        "overBudget",
        "promptVersion",
        "retrievedItems",
        "runId",
        "slimTurns",
        "toolExchangesKept",
        "turnsDropped",
        "turnsKept",
      ].sort(),
    );
    expect(fields["runId"]).toBe(runId);
    expect(fields["promptVersion"]).toBe(TEST_SYSTEM_PROMPT.versionId);
    // Every line this feature writes: the info line and any over-budget warning.
    const contextLines = harness.logs.filter(
      (line) => line.includes("Context built.") || line.includes("over budget"),
    );
    const contextText = contextLines.join("\n");
    expect(contextText).not.toContain(SENTINEL_HISTORY_TEXT);
    expect(contextText).not.toContain(ECHO);
    for (const row of harness.messagesOf(conversationId)) {
      expect(contextText).not.toContain(row.id);
    }
    expect(harness.logs.join("\n")).not.toContain(SENTINEL_HISTORY_TEXT);
  });
});

describe("context metadata", { timeout: TEST_TIMEOUT_MS }, () => {
  const METADATA_KEYS = [
    "budgetTokens",
    "estimatedInputTokens",
    "promptVersion",
    "toolExchangesKept",
    "turnsDropped",
    "turnsKept",
  ];

  it("is on the final answer and on the first tool round, and holds no text", async () => {
    const harness = createHarness(withTools());
    harness.provider.enqueue(toolCallsScript([toolCall()])).enqueue(textScript("The answer."));
    const conversationId = harness.createConversation();

    await send(harness, conversationId, "Question with SENTINEL-user-text");

    const [, round, , final] = harness.messagesOf(conversationId);
    for (const row of [round, final]) {
      const context = (defined(row).providerMetadata as { context: Record<string, unknown> })
        .context;
      expect(Object.keys(context).sort()).toEqual(METADATA_KEYS);
      expect(context["promptVersion"]).toBe(TEST_SYSTEM_PROMPT.versionId);
      expect(context["turnsKept"]).toBe(1);
      expect(Object.values(context).every((value) => typeof value !== "object")).toBe(true);
    }
    expect(JSON.stringify(final?.providerMetadata)).not.toContain("SENTINEL-user-text");
  });

  it("is only on the first round, not on later ones", async () => {
    const harness = createHarness(withTools());
    harness.provider
      .enqueue(toolCallsScript([toolCall({ text: "a" }, "call_1")]))
      .enqueue(toolCallsScript([toolCall({ text: "b" }, "call_2")]))
      .enqueue(textScript("Done."));
    const conversationId = harness.createConversation();

    await send(harness, conversationId, "Go");

    const rounds = harness
      .messagesOf(conversationId)
      .filter((row) => row.message.role === "assistant" && row.message.toolCalls.length > 0);
    expect(rounds).toHaveLength(2);
    expect(rounds[0]?.providerMetadata).toHaveProperty("context");
    expect(rounds[1]?.providerMetadata).not.toHaveProperty("context");
  });
});

describe(
  "the gateway wire body of a turn with a re-sent exchange",
  { timeout: TEST_TIMEOUT_MS },
  () => {
    const GATEWAY_REPLY = JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });

    async function wireMessagesOf(request: ModelRequest): Promise<Array<Record<string, unknown>>> {
      let sent = "";
      const http: HttpClient = {
        post: (httpRequest) => {
          sent = httpRequest.body;
          return Promise.resolve({
            status: 200,
            text: GATEWAY_REPLY,
            headers: { get: () => null },
          });
        },
        openStream: () => Promise.reject(new Error("not used")),
      };
      const gateway = new IbmGatewayProvider(
        {
          baseUrl: "https://gateway.test",
          apiKey: "sk-test-contract",
          model: "claude-sonnet-5-5",
          timeoutMs: 5_000,
          retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 },
        },
        { http },
      );
      await gateway.generate(request);
      return (JSON.parse(sent) as { messages: Array<Record<string, unknown>> }).messages;
    }

    it("has one system message first, tool_calls with null content, then matching tool messages", async () => {
      const harness = createHarness(withTools());
      harness.provider
        .enqueue(
          toolCallsScript([toolCall({ text: "a" }, "call_1"), toolCall({ text: "b" }, "call_2")]),
        )
        .enqueue(textScript("The answer."))
        .enqueue(textScript("Second."));
      const conversationId = harness.createConversation();
      await send(harness, conversationId, "First question");
      await send(harness, conversationId, "Next question");

      const messages = await wireMessagesOf(defined(harness.provider.requests.at(-1)));

      expect(messages.map((message) => message["role"])).toEqual([
        "system",
        "user",
        "assistant",
        "tool",
        "tool",
        "assistant",
        "user",
      ]);
      expect(messages.filter((message) => message["role"] === "system")).toHaveLength(1);
      const assistant = defined(messages[2]);
      expect(assistant["content"]).toBeNull();
      const wireCalls = assistant["tool_calls"] as Array<{ id: string }>;
      expect(wireCalls.map((wireCall) => wireCall.id)).toEqual(["call_1", "call_2"]);
      expect([messages[3], messages[4]].map((message) => message?.["tool_call_id"])).toEqual([
        "call_1",
        "call_2",
      ]);
    });
  },
);

describe("the budget", { timeout: TEST_TIMEOUT_MS }, () => {
  it("does not fail the run when the current message alone is over budget, and warns", async () => {
    const harness = createHarness({ contextBudgetTokens: 1 });
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();
    appendRow(harness, conversationId, userMessage("older question"));
    appendRow(harness, conversationId, assistantMessage("older answer"));

    const runId = await send(harness, conversationId, "a question over the tiny budget");

    expect(harness.runOf(runId).status).toBe("completed");
    const request = defined(harness.provider.requests[0]);
    // The current message stays whole, the older turn fell out.
    expect(roles(request)).toEqual(["system", "user"]);
    const context = harness.logs.find((line) => line.includes("Context built."));
    expect(JSON.parse(defined(context))).toMatchObject({ overBudget: true, turnsDropped: 1 });
    expect(
      harness.logs.some((line) => line.includes('"level":"warn"') && line.includes("over budget")),
    ).toBe(true);
  });
});

describe("the old history behaviours, through the integration path", () => {
  it("drops failed rows and keeps consecutive user messages unmerged", async () => {
    const harness = createHarness();
    harness.provider.enqueue(textScript("ok"));
    const conversationId = harness.createConversation();
    appendRow(harness, conversationId, userMessage("first"));
    appendRow(harness, conversationId, assistantMessage("partial"), "failed");
    appendRow(harness, conversationId, userMessage("second"));
    appendRow(harness, conversationId, assistantMessage(""), "cancelled");

    await send(harness, conversationId, "third");

    const request = defined(harness.provider.requests[0]);
    expect(roles(request)).toEqual(["system", "user", "user", "user"]);
    expect(allText(request)).not.toContain("partial");
  });

  it("counts turns after filtering, so many tool rows do not push older turns out", async () => {
    const harness = createHarness(withTools());
    const conversationId = harness.createConversation();
    appendRow(harness, conversationId, userMessage("oldest question"));
    appendRow(harness, conversationId, assistantMessage("oldest answer"));
    appendRow(harness, conversationId, userMessage("tool turn"));
    // 100 stray tool rows, which are filtered out and would have filled the old 40-row window.
    for (let index = 0; index < 100; index += 1) {
      appendRow(harness, conversationId, toolResultMessage(`stray_${String(index)}`, "x"));
    }
    appendRow(harness, conversationId, assistantMessage("tool turn answer"));
    harness.provider.enqueue(textScript("ok"));

    await send(harness, conversationId, "latest");

    const request = defined(harness.provider.requests[0]);
    expect(allText(request)).toContain("oldest question");
    expect(roles(request)).not.toContain("tool");
  });
});

describe("the history read limit cuts a long conversation", { timeout: TEST_TIMEOUT_MS }, () => {
  const ROWS_PER_TURN = 4;
  const TURNS = 60;
  const ASSISTANT_ROW_IN_TURN = 2;
  const TOOL_ROW_IN_TURN = 3;
  const ANSWER_ROW_IN_TURN = 4;

  /**
   * Turns of user, tool-call row, tool row and answer, each with its own call id, then
   * `trailingAnswers` plain answers. The read always takes the newest rows, so the number of
   * trailing rows decides where in a turn the oldest read row falls.
   */
  function seedLongConversation(harness: ChatHarness, trailingAnswers: number): string {
    const conversationId = harness.createConversation();
    for (let turn = 1; turn <= TURNS; turn += 1) {
      const callId = `call_${String(turn)}`;
      appendRow(harness, conversationId, userMessage(`question ${String(turn)}`));
      appendRow(harness, conversationId, assistantMessage("", [toolCall({ text: "a" }, callId)]));
      appendRow(harness, conversationId, toolResultMessage(callId, `result ${String(turn)}`));
      appendRow(harness, conversationId, assistantMessage(`answer ${String(turn)}`));
    }
    for (let extra = 1; extra <= trailingAnswers; extra += 1) {
      appendRow(harness, conversationId, assistantMessage(`extra answer ${String(extra)}`));
    }
    return conversationId;
  }

  function oldestReadRow(harness: ChatHarness, conversationId: string): StoredMessage {
    // The service reads the newest rows after storing the user message, so one slot is that row.
    const read = harness.storage.messages.listRecent(conversationId, HISTORY_READ_ROWS - 1);
    return defined(read[0]);
  }

  const CUTS = [
    {
      name: "between the user row and its tool-call row",
      trailing: 0,
      cutAt: ASSISTANT_ROW_IN_TURN,
    },
    { name: "at a tool row, so its tool-call row is lost", trailing: 1, cutAt: TOOL_ROW_IN_TURN },
    {
      name: "at an answer row, so the turn's user row is lost",
      trailing: 2,
      cutAt: ANSWER_ROW_IN_TURN,
    },
    { name: "exactly at a turn start", trailing: 3, cutAt: 1 },
  ] as const;

  it.each(CUTS)("sends no orphan row when the read cuts $name", async ({ trailing, cutAt }) => {
    const harness = createHarness(withTools());
    const conversationId = seedLongConversation(harness, trailing);
    expect(TURNS * ROWS_PER_TURN + trailing).toBeGreaterThan(HISTORY_READ_ROWS);
    const oldest = oldestReadRow(harness, conversationId);
    // Precondition: the read really starts at the intended row of its turn.
    expect((oldest.sequence - 1) % ROWS_PER_TURN).toBe(cutAt - 1);
    harness.provider.enqueue(textScript("ok"));

    await send(harness, conversationId, "latest question");

    const request = defined(harness.provider.requests[0]);
    expect(request.messages[0]?.role).toBe("system");
    // The first conversation message is a user message: nothing headless leads the window.
    expect(request.messages[1]?.role).toBe("user");
    expect(request.messages.at(-1)).toEqual(userMessage("latest question"));

    // Every tool message directly follows its own tool-call row, and every call is answered once.
    const answeredIds: string[] = [];
    const callIds: string[] = [];
    request.messages.forEach((message, index) => {
      if (message.role === "assistant") callIds.push(...message.toolCalls.map((call) => call.id));
      if (message.role !== "tool") return;
      answeredIds.push(message.toolCallId);
      const previous = request.messages[index - 1];
      const ownsId =
        previous?.role === "assistant" &&
        previous.toolCalls.some((call) => call.id === message.toolCallId);
      expect(ownsId).toBe(true);
    });
    expect(answeredIds).toEqual(callIds);
    expect(new Set(callIds).size).toBe(callIds.length);

    // The newest older turn is whole: question, call, result and answer, in this order.
    const newestTurnStart = request.messages.findIndex((message) =>
      allText({ messages: [message] }).includes(`question ${String(TURNS)}"`),
    );
    expect(
      request.messages.slice(newestTurnStart, newestTurnStart + ROWS_PER_TURN).map((m) => m.role),
    ).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(callIds.at(-1)).toBe(`call_${String(TURNS)}`);
  });

  it.each(CUTS)(
    "keeps every older turn the read still holds whole, cut $name",
    async ({ trailing }) => {
      const harness = createHarness(withTools());
      const conversationId = seedLongConversation(harness, trailing);
      const oldest = oldestReadRow(harness, conversationId);
      harness.provider.enqueue(textScript("ok"));

      await send(harness, conversationId, "latest question");

      const request = defined(harness.provider.requests[0]);
      // A turn whose user row is inside the read is complete in the read, so it must be kept whole.
      const firstWholeTurn =
        Math.floor((oldest.sequence - 1) / ROWS_PER_TURN) +
        1 +
        ((oldest.sequence - 1) % ROWS_PER_TURN === 0 ? 0 : 1);
      const expectedQuestions = Array.from(
        { length: TURNS - firstWholeTurn + 1 },
        (_, offset) => `question ${String(firstWholeTurn + offset)}`,
      );
      const sentQuestions = request.messages
        .filter((message) => message.role === "user")
        .map((message) => allText({ messages: [message] }));
      expect(sentQuestions).toHaveLength(expectedQuestions.length + 1);
      expectedQuestions.forEach((question, index) => {
        expect(sentQuestions[index]).toContain(question);
      });
      const toolRowsSent = request.messages.filter((message) => message.role === "tool");
      expect(toolRowsSent).toHaveLength(expectedQuestions.length);
      // The turns before the read are gone, as the read limit promises.
      expect(allText(request)).not.toContain(`question ${String(firstWholeTurn - 1)}"`);
    },
  );
});
