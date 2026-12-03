import type { Message, MessageStatus, StoredMessage, ToolCall } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { buildContext } from "./build-context.js";
import {
  createRowFactory,
  createRandom,
  perCharacter,
  toolDefinition,
} from "./testing/history-fixtures.js";
import type { RowFactory } from "./testing/history-fixtures.js";
import type { ContextInput } from "./types.js";

const SEEDS = [1, 7, 42, 1337, 20_260_101, 0xdeadbeef, 0x9e3779b9, 123_456_789];
const HISTORIES_PER_SEED = 60;
const MAX_TURNS = 8;
const WIRE_LIMIT = 64;

type Random = () => number;

const pick = <T>(random: Random, values: readonly T[]): T =>
  values[Math.floor(random() * values.length)] as T;
const chance = (random: Random, probability: number): boolean => random() < probability;
const text = (random: Random, prefix: string): string =>
  prefix + "x".repeat(Math.floor(random() * 40));

const GOOD_NAMES = ["test.echo", "obsidian.search", "web_search", "a.b.c"];
const BAD_NAMES = ["Bad Name", "has-hyphen", "a".repeat(WIRE_LIMIT + 1), ""];
// A small id pool makes collisions across turns likely.
const ID_POOL = ["c1", "c2", "c3", "c4", "c5", "c6"];

function randomStatus(random: Random): MessageStatus {
  return chance(random, 0.85)
    ? "complete"
    : pick(random, ["failed", "cancelled", "streaming"] as const);
}

function randomCalls(random: Random): ToolCall[] {
  const count = 1 + Math.floor(random() * 3);
  return Array.from({ length: count }, () => ({
    id: pick(random, ID_POOL),
    name: chance(random, 0.9) ? pick(random, GOOD_NAMES) : pick(random, BAD_NAMES),
    arguments: { q: "v" },
  }));
}

/** One turn with random, deliberately damaged exchanges and answers. */
function randomTurn(random: Random, rows: RowFactory, out: StoredMessage[]): void {
  out.push(rows.user(text(random, "u"), chance(random, 0.9) ? "complete" : "failed"));
  const exchanges = Math.floor(random() * 3);
  for (let index = 0; index < exchanges; index += 1) {
    const calls = randomCalls(random);
    out.push(rows.toolCalls(calls, chance(random, 0.9) ? "complete" : "failed"));
    for (const toolCall of calls) {
      if (chance(random, 0.9)) {
        const id = chance(random, 0.9) ? toolCall.id : "wrong";
        out.push(rows.result(id, text(random, "r"), randomStatus(random), chance(random, 0.2)));
      }
    }
    if (chance(random, 0.1)) {
      out.push(rows.result(pick(random, ID_POOL), "stray"));
    }
  }
  if (chance(random, 0.8)) {
    out.push(rows.answer(text(random, "a"), randomStatus(random)));
  }
}

function randomHistory(random: Random): StoredMessage[] {
  const rows = createRowFactory();
  const history: StoredMessage[] = [];
  if (chance(random, 0.2)) {
    history.push(rows.answer("headless"));
  }
  const turns = 1 + Math.floor(random() * MAX_TURNS);
  for (let turn = 0; turn < turns; turn += 1) {
    randomTurn(random, rows, history);
  }
  history.push(rows.user(text(random, "current")));
  return history;
}

/** Local re-implementation of the gateway request mapper's id and name rules. */
function violatesGatewayRules(messages: readonly Message[]): string | null {
  const known = new Set<string>();
  const answered = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const toolCall of message.toolCalls) {
        if (known.has(toolCall.id)) return "duplicate call id";
        known.add(toolCall.id);
        const wire = toolCall.name.replaceAll(".", "__");
        if (wire.length > WIRE_LIMIT || !/^[A-Za-z0-9._-]+$/.test(wire)) return "bad name";
      }
    } else if (message.role === "tool") {
      if (!known.has(message.toolCallId)) return "unknown tool message id";
      if (answered.has(message.toolCallId)) return "duplicate tool message";
      answered.add(message.toolCallId);
    }
  }
  return null;
}

function assertNoOrphans(messages: readonly Message[]): void {
  const answered = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.role !== "tool") return;
    // The tool message must directly follow its assistant row or other tool rows of that row.
    let back = index - 1;
    while (back >= 0 && messages[back]?.role === "tool") back -= 1;
    const owner = messages[back];
    expect(owner?.role).toBe("assistant");
    expect(
      owner?.role === "assistant" && owner.toolCalls.some((c) => c.id === message.toolCallId),
    ).toBe(true);
    answered.set(message.toolCallId, (answered.get(message.toolCallId) ?? 0) + 1);
  });
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const toolCall of message.toolCalls) {
      expect(answered.get(toolCall.id)).toBe(1);
    }
  }
}

describe("buildContext: seeded properties", () => {
  // Guards against a vacuous run: the generators must really produce kept and dropped exchanges.
  const coverage = { exchangesKept: 0, exchangesDropped: 0, slimTurns: 0, overBudget: 0 };

  for (const seed of SEEDS) {
    it(`holds every invariant over random histories (seed ${String(seed)})`, () => {
      const random = createRandom(seed);
      for (let run = 0; run < HISTORIES_PER_SEED; run += 1) {
        const history = randomHistory(random);
        const withTools = chance(random, 0.6);
        const budgetTokens = 1 + Math.floor(random() * 1_500);
        const input: ContextInput = {
          systemPrompt: "system",
          history,
          retrieved: [],
          offeredTools: withTools ? [toolDefinition()] : [],
          budgetTokens,
        };

        const built = buildContext(input, { estimateTokens: perCharacter });
        const { messages, stats } = built;
        const label = `seed ${String(seed)} run ${String(run)}`;

        coverage.exchangesKept += stats.toolExchangesKept;
        coverage.exchangesDropped += stats.incompleteExchangesDropped;
        coverage.slimTurns += stats.slimTurns;
        coverage.overBudget += stats.overBudget ? 1 : 0;

        // Exactly one system message, first.
        expect(messages[0]?.role, label).toBe("system");
        expect(
          messages.filter((m) => m.role === "system"),
          label,
        ).toHaveLength(1);

        // The last message is the current user message, taken from the last row.
        expect(messages.at(-1), label).toBe(history.at(-1)?.message);

        // The window is a contiguous suffix of turns: kept user messages, in order, are the
        // last N user rows of the history.
        const keptUsers = messages.filter((m) => m.role === "user");
        const allUsers = history.filter((row) => row.message.role === "user").map((r) => r.message);
        expect(keptUsers, label).toEqual(allUsers.slice(allUsers.length - keptUsers.length));
        expect(stats.turnsKept, label).toBe(keptUsers.length);
        expect(stats.turnsKept + stats.turnsDropped, label).toBe(allUsers.length);

        // No orphan tool messages, unique ids, gateway-acceptable.
        assertNoOrphans(messages);
        expect(violatesGatewayRules(messages), label).toBeNull();
        if (!withTools) {
          expect(
            messages.some((m) => m.role === "tool"),
            label,
          ).toBe(false);
          expect(stats.toolExchangesKept, label).toBe(0);
        }

        // Budget: within it unless the current message alone is over.
        if (!stats.overBudget) {
          expect(stats.estimatedInputTokens, label).toBeLessThanOrEqual(budgetTokens);
        }
        expect(stats.estimatedInputTokens, label).toBeGreaterThan(0);
        expect(stats.toolExchangesKept, label).toBe(
          messages.filter((m) => m.role === "assistant" && m.toolCalls.length > 0).length,
        );
      }
    });
  }

  it("exercises kept and dropped exchanges, slim turns and over-budget histories", () => {
    expect(coverage.exchangesKept).toBeGreaterThan(0);
    expect(coverage.exchangesDropped).toBeGreaterThan(0);
    expect(coverage.slimTurns).toBeGreaterThan(0);
    expect(coverage.overBudget).toBeGreaterThan(0);
  });
});
