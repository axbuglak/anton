import { describe, expect, it } from "vitest";
import { createActiveRuns } from "./active-runs.js";
import type { ActiveRun } from "./active-runs.js";

function claimed(result: ActiveRun | "busy" | "full"): ActiveRun {
  if (typeof result === "string") throw new Error(`expected a claim, got ${result}`);
  return result;
}

async function settlesWithin(promise: Promise<void>): Promise<boolean> {
  const marker = Symbol("pending");
  const winner = await Promise.race([
    promise,
    new Promise<symbol>((resolve) => {
      setImmediate(() => {
        resolve(marker);
      });
    }),
  ]);
  return winner !== marker;
}

describe("createActiveRuns", () => {
  it("claims one run per conversation", () => {
    const runs = createActiveRuns(4);

    const first = claimed(runs.claim("conv_A", "run_1"));

    expect(first.status).toBe("running");
    expect(first.controller.signal.aborted).toBe(false);
    expect(runs.claim("conv_A", "run_2")).toBe("busy");
    expect(runs.get("run_1")).toBe(first);
    expect(runs.get("run_2")).toBeUndefined();
    expect(runs.size).toBe(1);
  });

  it("refuses a claim at capacity, and busy takes precedence over full", () => {
    const runs = createActiveRuns(2);
    runs.claim("conv_A", "run_1");
    runs.claim("conv_B", "run_2");

    expect(runs.claim("conv_C", "run_3")).toBe("full");
    expect(runs.claim("conv_A", "run_4")).toBe("busy");
    expect(runs.size).toBe(2);
  });

  it("finds the run of a conversation, also while it is cancelling, until release", () => {
    const runs = createActiveRuns(2);
    const run = claimed(runs.claim("conv_A", "run_1"));
    expect(runs.getByConversation("conv_B")).toBeUndefined();

    run.status = "cancelling";

    expect(runs.getByConversation("conv_A")).toBe(run);
    runs.release("run_1");
    expect(runs.getByConversation("conv_A")).toBeUndefined();
  });

  it("frees the conversation and a slot on release", () => {
    const runs = createActiveRuns(1);
    runs.claim("conv_A", "run_1");

    runs.release("run_1");

    expect(runs.size).toBe(0);
    expect(runs.get("run_1")).toBeUndefined();
    expect(claimed(runs.claim("conv_A", "run_2")).runId).toBe("run_2");
  });

  it("ignores release of an unknown or already released run", () => {
    const runs = createActiveRuns(2);
    runs.claim("conv_A", "run_1");

    runs.release("run_unknown");
    runs.release("run_1");
    runs.release("run_1");

    expect(runs.size).toBe(0);
  });

  it("does not let a stale release free a newer run of the same conversation", () => {
    const runs = createActiveRuns(2);
    runs.claim("conv_A", "run_1");
    runs.release("run_1");
    runs.claim("conv_A", "run_2");

    runs.release("run_1");

    expect(runs.get("run_2")).toBeDefined();
    expect(runs.claim("conv_A", "run_3")).toBe("busy");
  });

  it("resolves finished on release, and markFinished twice is harmless", async () => {
    const runs = createActiveRuns(2);
    const run = claimed(runs.claim("conv_A", "run_1"));
    expect(await settlesWithin(run.finished)).toBe(false);

    runs.release("run_1");
    run.markFinished();

    expect(await settlesWithin(run.finished)).toBe(true);
  });

  it("is idle at once when empty", async () => {
    expect(await settlesWithin(createActiveRuns(1).idle())).toBe(true);
  });

  it("resolves idle only after every run is released", async () => {
    const runs = createActiveRuns(3);
    runs.claim("conv_A", "run_1");
    runs.claim("conv_B", "run_2");
    const idle = runs.idle();

    runs.release("run_1");
    expect(await settlesWithin(idle)).toBe(false);
    runs.release("run_2");

    expect(await settlesWithin(idle)).toBe(true);
  });

  it("waits for a run claimed while idle() is already waiting", async () => {
    const runs = createActiveRuns(3);
    runs.claim("conv_A", "run_1");
    const idle = runs.idle();
    runs.claim("conv_B", "run_2");

    runs.release("run_1");
    await Promise.resolve();
    expect(await settlesWithin(idle)).toBe(false);
    runs.release("run_2");

    expect(await settlesWithin(idle)).toBe(true);
  });

  it("aborts every controller but keeps the runs registered", () => {
    const runs = createActiveRuns(3);
    const first = claimed(runs.claim("conv_A", "run_1"));
    const second = claimed(runs.claim("conv_B", "run_2"));

    runs.abortAll();

    expect(first.controller.signal.aborted).toBe(true);
    expect(second.controller.signal.aborted).toBe(true);
    expect(first.status).toBe("cancelling");
    expect(runs.size).toBe(2);
  });
});
