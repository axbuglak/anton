import { describe, expect, it } from "vitest";
import { succeededResult } from "../testing/in-memory-ports.js";
import type { ModelTurnStep, ToolExecutorStep } from "../testing/in-memory-ports.js";
import { answerTurn, call, createLoopHarness, toolCallsTurn } from "../testing/loop-harness.js";
import { AGENT_LIMIT_RANGES } from "./limits.js";
import type { AgentLimits } from "./limits.js";

const SCRIPT_COUNT = 200;

/** Small deterministic PRNG (mulberry32), so a failing seed can be replayed. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

function randomLimits(random: () => number): AgentLimits {
  return {
    maxToolRounds: pick(random, 1, 6),
    maxToolExecutions: pick(random, 1, 10),
    maxWallClockMs: pick(random, AGENT_LIMIT_RANGES.maxWallClockMs.min, 20_000),
    maxTransientRetries: pick(random, 0, 3),
  };
}

describe("the loop always terminates within its limits (property)", () => {
  it.each(Array.from({ length: SCRIPT_COUNT }, (_, seed) => seed))("seed %i", async (seed) => {
    const random = createRandom(seed);
    const limits = randomLimits(random);
    const controller = new AbortController();
    let nextCallId = 0;
    // A call id is repeated now and then: the loop must stop that too.
    const freshCall = () => call(random() < 0.05 ? "c1" : `c${String((nextCallId += 1))}`);

    // The script never runs out: each model call draws the next random turn, so only the
    // loop's own limits can end a run that keeps asking for tools.
    const nextTurn = (): ModelTurnStep => {
      const roll = random();
      const jump = random() < 0.15 ? pick(random, 1000, 15_000) : 0;
      const abort = random() < 0.05;
      const act = (): void => {
        if (jump > 0) harness.clock.advance(jump);
        if (abort) controller.abort();
      };
      if (roll < 0.55) {
        const calls = Array.from({ length: pick(random, 1, 4) }, freshCall);
        return () => {
          act();
          return toolCallsTurn(calls, "t");
        };
      }
      if (roll < 0.75) {
        return () => {
          act();
          return answerTurn("a");
        };
      }
      if (roll < 0.9) {
        return () => {
          act();
          return {
            kind: "failed",
            text: "",
            error: { code: "unavailable", message: "m", retryable: random() < 0.5 },
            producedOutput: random() < 0.3,
            usage: null,
          };
        };
      }
      return () => {
        act();
        return { kind: "cancelled", text: "" };
      };
    };
    const executorStep: ToolExecutorStep = (c) => {
      if (random() < 0.1) harness.clock.advance(pick(random, 1000, 15_000));
      if (random() < 0.03) controller.abort();
      return succeededResult(c);
    };

    const harness = createLoopHarness({
      turns: nextTurn,
      executorSteps: () => executorStep,
      limits,
      signal: controller.signal,
      deps: { schedule: (callback) => (callback(), () => undefined) },
    });

    const outcome = await harness.run();

    const modelCalls = harness.turn.calls.length;
    const rounds = harness.transcript.entries.filter((entry) => entry.kind === "round").length;
    expect(modelCalls).toBeLessThanOrEqual(limits.maxToolRounds + 1 + limits.maxTransientRetries);
    expect(harness.executor.calls.length).toBeLessThanOrEqual(limits.maxToolExecutions);
    expect(rounds).toBeLessThanOrEqual(limits.maxToolRounds);
    expect(["completed", "failed", "cancelled"]).toContain(outcome.kind);
    if (outcome.kind === "failed") {
      expect(["provider", "internal"]).toContain(outcome.cause);
    }
    const ordinals = harness.executor.calls.map((entry) => entry.scope.callOrdinal);
    expect(ordinals).toEqual(ordinals.map((_, index) => index + 1));
    // The recording run state throws on an illegal edge, which would show as an internal failure.
    if (outcome.kind === "failed" && outcome.cause === "internal") {
      throw new Error(`seed ${String(seed)} ended internally`);
    }
    if (outcome.kind === "completed") {
      expect(["model_running", "continuing_model"]).toContain(harness.runState.status);
    }
  });
});
