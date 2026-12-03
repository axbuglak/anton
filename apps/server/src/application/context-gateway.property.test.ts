import {
  buildContext,
  createHeuristicEstimator,
  createRedactor,
  redactMessages,
} from "@anton/agent-runtime";
import {
  assistantMessage,
  toolResultMessage,
  userMessage,
  type Message,
  type MessageStatus,
  type StoredMessage,
  type ToolCall,
} from "@anton/domain";
import { IbmGatewayProvider } from "@anton/model-providers";
import type { HttpClient, ToolDefinition } from "@anton/model-providers";
import { describe, expect, it } from "vitest";

// Seeded random, deliberately damaged histories go through the real context builder, the real
// redactor and then the REAL gateway request mapper (via `IbmGatewayProvider.generate` with an
// injected HttpClient, the same seam as the contract test). The builder promises a request the
// mapper never refuses and that the gateway would accept structurally. P3-05 review follow-up.

const SEEDS = [3, 11, 42, 2024, 20_260_101, 0xc0ffee, 0x9e3779b9, 987_654_321];
const HISTORIES_PER_SEED = 40;
const MAX_TURNS = 8;
const MAX_BUDGET_TOKENS = 3_000;
const MAX_FILLER_CHARS = 120;
const WIRE_NAME_LIMIT = 64;

const GATEWAY_REPLY = JSON.stringify({
  choices: [{ finish_reason: "stop", message: { content: "ok" } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

type Random = () => number;

/** Small seeded PRNG (mulberry32): reproducible, no dependency. */
function createRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pick = <T>(random: Random, values: readonly T[]): T =>
  values[Math.floor(random() * values.length)] as T;
const chance = (random: Random, probability: number): boolean => random() < probability;

// A small id pool makes collisions across turns likely.
const ID_POOL = ["c1", "c2", "c3", "c4", "c5"];
const GOOD_NAMES = ["test.echo", "obsidian.search", "web_search", "a.b.c"];
const BAD_NAMES = ["Bad Name", "has space", "a".repeat(WIRE_NAME_LIMIT + 1), "", "semi;colon"];
// Secrets after escapes are what the redactor must catch in the real wire body too.
const FAKE_KEY = "sk-" + "q".repeat(30);
const FILLERS = ["plain", "line\nbreak", `key ${FAKE_KEY}`, "tab\there", 'quote " and \\ slash'];

function filler(random: Random): string {
  return pick(random, FILLERS) + "x".repeat(Math.floor(random() * MAX_FILLER_CHARS));
}

function randomStatus(random: Random): MessageStatus {
  return chance(random, 0.85)
    ? "complete"
    : pick(random, ["failed", "cancelled", "streaming"] as const);
}

function randomCalls(random: Random): ToolCall[] {
  const count = 1 + Math.floor(random() * 3);
  return Array.from({ length: count }, () => ({
    id: pick(random, ID_POOL),
    name: chance(random, 0.85) ? pick(random, GOOD_NAMES) : pick(random, BAD_NAMES),
    arguments: { q: filler(random) },
  }));
}

function createRowSink() {
  const rows: StoredMessage[] = [];
  return {
    rows,
    add(message: Message, status: MessageStatus = "complete"): void {
      const sequence = rows.length + 1;
      rows.push({
        id: `msg_${String(sequence)}`,
        conversationId: "conv_1",
        sequence,
        message,
        status,
        providerMetadata: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    },
  };
}

function randomHistory(random: Random): StoredMessage[] {
  const sink = createRowSink();
  if (chance(random, 0.2)) sink.add(assistantMessage("headless answer"));
  const turns = 1 + Math.floor(random() * MAX_TURNS);
  for (let turn = 0; turn < turns; turn += 1) {
    sink.add(userMessage(filler(random)), chance(random, 0.9) ? "complete" : "failed");
    const exchanges = Math.floor(random() * 3);
    for (let exchange = 0; exchange < exchanges; exchange += 1) {
      const calls = randomCalls(random);
      sink.add(assistantMessage("", calls), chance(random, 0.9) ? "complete" : "failed");
      for (const call of calls) {
        if (!chance(random, 0.9)) continue;
        const id = chance(random, 0.9) ? call.id : "wrong";
        sink.add(toolResultMessage(id, filler(random), chance(random, 0.2)), randomStatus(random));
      }
      if (chance(random, 0.1)) sink.add(toolResultMessage(pick(random, ID_POOL), "stray"));
    }
    if (chance(random, 0.8)) sink.add(assistantMessage(filler(random)), randomStatus(random));
  }
  sink.add(userMessage(filler(random)));
  return sink.rows;
}

interface WireToolCall {
  readonly id: string;
  readonly function: { readonly name: string };
}
interface WireMessage {
  readonly role: string;
  readonly content: string | null;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly WireToolCall[];
}

function createRecordingGateway(): { gateway: IbmGatewayProvider; sentBody: () => string } {
  let sent = "";
  const http: HttpClient = {
    post: (request) => {
      sent = request.body;
      return Promise.resolve({ status: 200, text: GATEWAY_REPLY, headers: { get: () => null } });
    },
    openStream: () => Promise.reject(new Error("not used")),
  };
  const gateway = new IbmGatewayProvider(
    {
      baseUrl: "https://gateway.test",
      apiKey: "sk-test-contract-key-0001",
      model: "claude-sonnet-5-5",
      timeoutMs: 5_000,
      retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 },
    },
    { http },
  );
  return { gateway, sentBody: () => sent };
}

/** What the gateway needs: each tool message follows its own assistant row, once, with unique ids. */
function assertWireStructure(messages: readonly WireMessage[], label: string): void {
  expect(messages[0]?.role, label).toBe("system");
  expect(
    messages.filter((message) => message.role === "system"),
    label,
  ).toHaveLength(1);
  expect(messages.at(-1)?.role, label).toBe("user");

  const seenCallIds = new Set<string>();
  const answeredCallIds = new Set<string>();
  let openCallIds = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool") {
      const id = message.tool_call_id ?? "";
      expect(openCallIds.has(id), label).toBe(true);
      expect(answeredCallIds.has(id), label).toBe(false);
      answeredCallIds.add(id);
      continue;
    }
    // Anything but a tool message closes the previous exchange: all of its calls are answered.
    for (const id of openCallIds) expect(answeredCallIds.has(id), label).toBe(true);
    openCallIds = new Set<string>();
    for (const call of message.tool_calls ?? []) {
      expect(seenCallIds.has(call.id), label).toBe(false);
      seenCallIds.add(call.id);
      openCallIds.add(call.id);
      expect(call.function.name, label).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    }
  }
  expect(openCallIds.size, label).toBe(0);
}

describe("buildContext output through the real gateway mapper", () => {
  const estimateTokens = createHeuristicEstimator();
  const redact = createRedactor({ literals: [] });
  const echoTool: ToolDefinition = {
    name: "test.echo",
    description: "Echo.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
  const coverage = { toolExchanges: 0, dropped: 0, overBudget: 0, requests: 0 };

  for (const seed of SEEDS) {
    it(`never makes the mapper throw and keeps the wire structure (seed ${String(seed)})`, async () => {
      const random = createRandom(seed);
      for (let run = 0; run < HISTORIES_PER_SEED; run += 1) {
        const history = randomHistory(random);
        const offered = chance(random, 0.6);
        const label = `seed ${String(seed)} run ${String(run)}`;
        const { messages, stats } = buildContext(
          {
            systemPrompt: "system prompt",
            history,
            retrieved: [],
            offeredTools: offered ? [echoTool] : [],
            budgetTokens: 1 + Math.floor(random() * MAX_BUDGET_TOKENS),
          },
          { estimateTokens },
        );
        const { gateway, sentBody } = createRecordingGateway();

        // The loop redacts every outgoing request, then the adapter maps it.
        await gateway.generate({
          messages: redactMessages(messages, redact),
          ...(offered ? { tools: [echoTool] } : {}),
        });

        const body = sentBody();
        expect(body, label).not.toContain(FAKE_KEY);
        const wire = JSON.parse(body) as { messages: WireMessage[] };
        assertWireStructure(wire.messages, label);
        if (!offered) {
          expect(
            wire.messages.some((message) => message.role === "tool"),
            label,
          ).toBe(false);
        }
        coverage.requests += 1;
        coverage.toolExchanges += stats.toolExchangesKept;
        coverage.dropped += stats.incompleteExchangesDropped;
        coverage.overBudget += stats.overBudget ? 1 : 0;
      }
    });
  }

  it("really exercised kept and dropped exchanges and tight budgets", () => {
    expect(coverage.requests).toBe(SEEDS.length * HISTORIES_PER_SEED);
    expect(coverage.toolExchanges).toBeGreaterThan(0);
    expect(coverage.dropped).toBeGreaterThan(0);
    expect(coverage.overBudget).toBeGreaterThan(0);
  });
});
