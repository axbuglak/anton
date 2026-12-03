import { createInMemoryChatRepositories, IllegalRunTransitionError } from "@anton/domain";
import type { ChatRepositories, RunRepository } from "@anton/domain";
import { safeRunError } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { createSystemClock } from "../clock/system-clock.js";
import { createIdGenerator } from "../ids/create-id-generator.js";
import type { Logger } from "../logging/logger.js";
import { createRunTracker, StaleRunError } from "./run-tracker.js";

const SECRET = "SECRET-marker-must-not-leak";

function setup() {
  const repositories: ChatRepositories = createInMemoryChatRepositories({
    clock: createSystemClock(),
    ids: createIdGenerator(),
  });
  const lines: string[] = [];
  const write = (): void => undefined;
  const logger: Logger = {
    debug: write,
    info: write,
    warn: write,
    error: (fields, message) => lines.push(JSON.stringify({ message, ...fields })),
    child: () => logger,
  };
  const conversationId = repositories.conversations.create({}).id;
  const tracker = createRunTracker(repositories.runs, logger);
  const run = tracker.begin({ id: "run_01A", conversationId, providerId: "fake", modelId: null });
  return { repositories, tracker, run, lines, conversationId };
}

describe("createRunTracker", () => {
  it("begins a run in received and advances it", () => {
    const { tracker, run } = setup();

    const next = tracker.advance(run.id, {
      expected: "received",
      next: "context_building",
      reason: "input_stored",
    });

    expect(run.status).toBe("received");
    expect(next.status).toBe("context_building");
  });

  it("throws a StaleRunError with both statuses when the run moved on", () => {
    const { tracker, run } = setup();
    tracker.advance(run.id, { expected: "received", next: "cancelled", reason: "user_cancel" });

    expect(() =>
      tracker.advance(run.id, {
        expected: "received",
        next: "context_building",
        reason: "input_stored",
      }),
    ).toThrow(StaleRunError);
  });

  it("lets an illegal transition through as the typed repository error", () => {
    const { tracker, run } = setup();

    expect(() =>
      tracker.advance(run.id, {
        expected: "received",
        next: "completed",
        reason: "answer_complete",
      }),
    ).toThrow(IllegalRunTransitionError);
  });

  it("tryAdvance returns true on success and false on a stale run, without throwing", () => {
    const { tracker, run, lines } = setup();

    const first = tracker.tryAdvance(run.id, {
      expected: "received",
      next: "cancelled",
      reason: "user_cancel",
    });
    const second = tracker.tryAdvance(run.id, {
      expected: "received",
      next: "failed",
      reason: "internal_error",
      error: safeRunError("internal", false),
    });

    expect([first, second]).toEqual([true, false]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ runId: run.id, next: "failed" });
  });

  it("tryAdvance logs a repository failure by code only", () => {
    const { repositories, lines } = setup();
    const failing: RunRepository = {
      ...repositories.runs,
      transition: () => {
        throw new Error(SECRET);
      },
    };
    const tracker = createRunTracker(failing, {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (fields, message) => lines.push(JSON.stringify({ message, ...fields })),
      child: () => {
        throw new Error("not used");
      },
    });

    expect(
      tracker.tryAdvance("run_01A", {
        expected: "received",
        next: "cancelled",
        reason: "user_cancel",
      }),
    ).toBe(false);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines.join("\n")).toContain("Error");
  });

  it("tryFail fails a run from its current status", () => {
    const { tracker, repositories, run } = setup();
    tracker.advance(run.id, {
      expected: "received",
      next: "context_building",
      reason: "input_stored",
    });

    const failed = tracker.tryFail(run.id, "persist_failed", safeRunError("internal", false));

    expect(failed).toBe(true);
    expect(repositories.runs.get(run.id)).toMatchObject({
      status: "failed",
      errorCode: "internal",
      errorRetryable: false,
    });
    expect(repositories.runs.listTransitions(run.id).map((row) => row.from)).toEqual([
      null,
      "received",
      "context_building",
    ]);
  });

  it("tryFail does nothing for a finished or unknown run", () => {
    const { tracker, run } = setup();
    tracker.advance(run.id, { expected: "received", next: "cancelled", reason: "user_cancel" });

    expect(tracker.tryFail(run.id, "internal_error", safeRunError("internal", false))).toBe(false);
    expect(tracker.tryFail("run_missing", "internal_error", safeRunError("internal", false))).toBe(
      false,
    );
  });
});
