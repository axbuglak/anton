import type { AntonEvent } from "@anton/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { delta, resetEventSeq, runCompleted, runStarted } from "./events.js";
import { createScriptedRun } from "./scripted-run.js";

async function collect(source: AsyncGenerator<AntonEvent, void, void>): Promise<AntonEvent[]> {
  const events: AntonEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}

beforeEach(resetEventSeq);

describe("createScriptedRun", () => {
  it("delivers queued and later pushed events in order, then ends", async () => {
    const run = createScriptedRun();
    const first = runStarted();
    run.push(first);
    const consumer = collect(run.stream("run_A", { afterSeq: 3 }));
    const second = delta("a");
    const third = runCompleted();
    run.push(second);
    run.push(third);
    run.end();

    expect(await consumer).toEqual([first, second, third]);
    expect(run.calls).toEqual([{ runId: "run_A", afterSeq: 3 }]);
    expect(run.isAborted).toBe(false);
  });

  it("throws the scripted failure after the queued events", async () => {
    const run = createScriptedRun();
    const failure = new Error("boom");
    run.push(delta("a"));
    run.fail(failure);

    const seen: AntonEvent[] = [];
    await expect(
      (async () => {
        for await (const event of run.stream("run_A")) seen.push(event);
      })(),
    ).rejects.toBe(failure);
    expect(seen).toHaveLength(1);
  });

  it("rejects with the abort reason while waiting and reports isAborted", async () => {
    const run = createScriptedRun();
    const controller = new AbortController();
    const reason = new Error("stopped");
    const pending = collect(run.stream("run_A", { signal: controller.signal }));
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(run.isAborted).toBe(true);
  });

  it("rejects at once when the signal is already aborted", async () => {
    const run = createScriptedRun();
    const controller = new AbortController();
    controller.abort(new Error("early"));

    await expect(collect(run.stream("run_A", { signal: controller.signal }))).rejects.toThrow(
      "early",
    );
    expect(run.isAborted).toBe(true);
  });

  it("marks the run aborted when the consumer closes the generator early", async () => {
    const run = createScriptedRun();
    run.push(delta("a"));
    const generator = run.stream("run_A");
    await generator.next();
    await generator.return();

    expect(run.isAborted).toBe(true);
  });

  it("records one call per attach and serves later events to the next attach", async () => {
    const run = createScriptedRun();
    run.fail(new Error("lost"));
    await expect(collect(run.stream("run_A"))).rejects.toThrow("lost");

    const done = runCompleted();
    run.push(done);
    run.end();
    expect(await collect(run.stream("run_A", { afterSeq: 5 }))).toEqual([done]);
    expect(run.calls).toEqual([
      { runId: "run_A", afterSeq: 0 },
      { runId: "run_A", afterSeq: 5 },
    ]);
  });
});
