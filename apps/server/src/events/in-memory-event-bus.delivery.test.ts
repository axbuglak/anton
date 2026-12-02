import { EventBusError } from "@anton/domain";
import type { AntonEvent, EventStreamCloseReason, SubscribeResult } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  ManualClock,
  completedInput,
  deltaInput,
  recordingListener,
  startedInput,
} from "./event-bus.test-support.js";
import { createInMemoryEventBus } from "./in-memory-event-bus.js";

function createBus(onListenerError: (error: unknown) => void = () => undefined) {
  const clock = new ManualClock();
  const bus = createInMemoryEventBus({ clock, onListenerError });
  return { bus, clock };
}

function subscribedOf(result: SubscribeResult) {
  if (result.status !== "subscribed") throw new Error(`expected subscribed, got ${result.status}`);
  return result;
}

function replaySeqs(result: SubscribeResult): number[] {
  return subscribedOf(result).replay.map((event) => event.seq);
}

describe("synchronous delivery", () => {
  it("delivers to every subscriber in publish order", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const first = recordingListener();
    const second = recordingListener();
    bus.subscribe("run_A", first, { afterSeq: 1 });
    bus.subscribe("run_A", second, { afterSeq: 1 });

    bus.publish(deltaInput("run_A"));
    bus.publish(deltaInput("run_A"));

    expect(first.seqs()).toEqual([2, 3]);
    expect(second.seqs()).toEqual([2, 3]);
  });

  it("delivers a run's events only to its own subscribers", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(startedInput("run_B"));
    const listener = recordingListener();
    bus.subscribe("run_A", listener, { afterSeq: 1 });

    bus.publish(deltaInput("run_B"));
    bus.publish(deltaInput("run_A"));

    expect(listener.events.map((event) => event.runId)).toEqual(["run_A"]);
  });

  it("keeps order when a listener publishes from inside onEvent", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    let published = false;
    const publisher = recordingListener(() => {
      if (published) return;
      published = true;
      bus.publish(deltaInput("run_A", "from-listener-1"));
      bus.publish(deltaInput("run_A", "from-listener-2"));
    });
    const observer = recordingListener();
    bus.subscribe("run_A", publisher, { afterSeq: 1 });
    bus.subscribe("run_A", observer, { afterSeq: 1 });

    bus.publish(deltaInput("run_A", "first"));

    expect(publisher.seqs()).toEqual([2, 3, 4]);
    expect(observer.seqs()).toEqual([2, 3, 4]);
  });

  it("returns the stamped event from a re-entrant publish before delivering it", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    let returned: AntonEvent | undefined;
    let deliveredWhileInside = -1;
    const listener = recordingListener((event) => {
      if (event.seq !== 2) return;
      returned = bus.publish(deltaInput("run_A"));
      deliveredWhileInside = listener.events.length;
    });
    bus.subscribe("run_A", listener, { afterSeq: 1 });

    bus.publish(deltaInput("run_A"));

    expect(returned?.seq).toBe(3);
    expect(deliveredWhileInside).toBe(1);
    expect(listener.seqs()).toEqual([2, 3]);
  });

  it("neither duplicates nor loses events when a listener subscribes during a drain", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const late = recordingListener();
    let lateReplay: number[] = [];
    const trigger = recordingListener((event) => {
      if (event.seq !== 2) return;
      // Seq 3 is appended but not yet delivered to anyone when the late subscriber joins.
      bus.publish(deltaInput("run_A"));
      lateReplay = replaySeqs(bus.subscribe("run_A", late, { afterSeq: 1 }));
    });
    bus.subscribe("run_A", trigger, { afterSeq: 1 });

    bus.publish(deltaInput("run_A"));
    bus.publish(deltaInput("run_A"));

    expect([...lateReplay, ...late.seqs()]).toEqual([2, 3, 4]);
    expect(trigger.seqs()).toEqual([2, 3, 4]);
  });

  it("lets a listener unsubscribe itself and another during a drain", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const subscriptions: { unsubscribe(): void }[] = [];
    const quitter = recordingListener(() => {
      subscriptions.forEach((s) => {
        s.unsubscribe();
      });
    });
    const victim = recordingListener();
    for (const listener of [quitter, victim]) {
      const result = subscribedOf(bus.subscribe("run_A", listener, { afterSeq: 1 }));
      subscriptions.push(result.subscription);
    }

    bus.publish(deltaInput("run_A"));
    bus.publish(deltaInput("run_A"));

    expect(quitter.seqs()).toEqual([2]);
    expect(victim.events).toEqual([]);
    expect(bus.subscriberCount("run_A")).toBe(0);
  });
});

describe("listener isolation", () => {
  it("reports a throwing listener, closes and removes it, and keeps the others running", () => {
    const reported: { error: unknown }[] = [];
    const { bus } = createBus((error) => reported.push({ error }));
    bus.publish(startedInput("run_A"));
    const failure = new Error("boom");
    const broken = recordingListener(() => {
      throw failure;
    });
    const healthy = recordingListener();
    bus.subscribe("run_A", broken, { afterSeq: 1 });
    bus.subscribe("run_A", healthy, { afterSeq: 1 });

    expect(() => bus.publish(deltaInput("run_A"))).not.toThrow();
    bus.publish(deltaInput("run_A"));

    expect(reported).toEqual([{ error: failure }]);
    expect(broken.closes).toEqual(["listener-failed"]);
    expect(broken.seqs()).toEqual([2]);
    expect(healthy.seqs()).toEqual([2, 3]);
    expect(bus.subscriberCount("run_A")).toBe(1);
  });

  it("passes the run and seq of the failed delivery to the error hook", () => {
    const contexts: unknown[] = [];
    const clock = new ManualClock();
    const bus = createInMemoryEventBus({
      clock,
      onListenerError: (_error, context) => contexts.push(context),
    });
    bus.publish(startedInput("run_A"));
    bus.subscribe(
      "run_A",
      recordingListener(() => {
        throw new Error("boom");
      }),
      { afterSeq: 1 },
    );

    bus.publish(deltaInput("run_A"));

    expect(contexts).toEqual([{ runId: "run_A", seq: 2 }]);
  });

  it("survives an error hook that throws", () => {
    const { bus } = createBus(() => {
      throw new Error("hook failed");
    });
    bus.publish(startedInput("run_A"));
    const broken = recordingListener(() => {
      throw new Error("boom");
    });
    const healthy = recordingListener();
    bus.subscribe("run_A", broken, { afterSeq: 1 });
    bus.subscribe("run_A", healthy, { afterSeq: 1 });

    expect(() => bus.publish(deltaInput("run_A"))).not.toThrow();
    bus.publish(deltaInput("run_A"));

    expect(broken.closes).toEqual(["listener-failed"]);
    expect(healthy.seqs()).toEqual([2, 3]);
  });

  it("reports an onClose that throws and does not stop the other closes", () => {
    const reported: unknown[] = [];
    const { bus } = createBus((error) => reported.push(error));
    bus.publish(startedInput("run_A"));
    const failure = new Error("close failed");
    const closing = {
      ...recordingListener(),
      onClose: () => {
        throw failure;
      },
    };
    const healthy = recordingListener();
    bus.subscribe("run_A", closing, { afterSeq: 1 });
    bus.subscribe("run_A", healthy, { afterSeq: 1 });

    bus.publish(completedInput("run_A"));

    expect(reported).toEqual([failure]);
    expect(healthy.closes).toEqual(["run-ended"]);
  });
});

describe("terminal event", () => {
  it("delivers it to everyone, then closes and removes all subscribers", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const first = recordingListener();
    const second = recordingListener();
    bus.subscribe("run_A", first, { afterSeq: 1 });
    bus.subscribe("run_A", second, { afterSeq: 1 });

    bus.publish(completedInput("run_A"));

    for (const listener of [first, second]) {
      expect(listener.events.map((event) => event.type)).toEqual(["run.completed"]);
      expect(listener.closes).toEqual(["run-ended"]);
    }
    expect(bus.subscriberCount("run_A")).toBe(0);
  });

  it("delivers events a listener queued before the terminal event, then closes", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const listener = recordingListener((event) => {
      if (event.seq === 2) bus.publish(completedInput("run_A"));
    });
    bus.subscribe("run_A", listener, { afterSeq: 1 });

    bus.publish(deltaInput("run_A"));

    expect(listener.seqs()).toEqual([2, 3]);
    expect(listener.closes).toEqual(["run-ended"]);
  });

  it("does not register a subscriber whose replay ends with the terminal event", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(completedInput("run_A"));
    const listener = recordingListener();

    const result = bus.subscribe("run_A", listener, { afterSeq: 0 });

    const subscribed = subscribedOf(result);
    expect(subscribed.replay.map((event) => event.seq)).toEqual([1, 2]);
    expect(subscribed.runEnded).toBe(true);
    expect(bus.subscriberCount("run_A")).toBe(0);
    expect(listener.closes).toEqual([]);
    expect(() => {
      subscribed.subscription.unsubscribe();
    }).not.toThrow();
  });

  it("reports runEnded for a partial replay of a finished run, without registering", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(deltaInput("run_A"));
    bus.publish(completedInput("run_A"));

    const result = subscribedOf(bus.subscribe("run_A", recordingListener(), { afterSeq: 2 }));

    expect(result.replay.map((event) => event.seq)).toEqual([3]);
    expect(result.runEnded).toBe(true);
    expect(bus.subscriberCount()).toBe(0);
  });

  it("reports runEnded false and registers the subscriber while the run is live", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));

    const result = subscribedOf(bus.subscribe("run_A", recordingListener()));

    expect(result.runEnded).toBe(false);
    expect(bus.subscriberCount("run_A")).toBe(1);
  });

  it("does not register a subscriber that is already caught up on a finished run", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(completedInput("run_A"));

    const result = subscribedOf(bus.subscribe("run_A", recordingListener(), { afterSeq: 2 }));

    expect(result.replay).toEqual([]);
    expect(result.runEnded).toBe(true);
    expect(bus.subscriberCount()).toBe(0);
  });
});

describe("unsubscribe", () => {
  it("is idempotent and stops delivery", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    const listener = recordingListener();
    const result = subscribedOf(bus.subscribe("run_A", listener, { afterSeq: 1 }));

    result.subscription.unsubscribe();
    result.subscription.unsubscribe();
    bus.publish(deltaInput("run_A"));

    expect(listener.events).toEqual([]);
    expect(listener.closes).toEqual([]);
    expect(bus.subscriberCount("run_A")).toBe(0);
  });

  it("counts subscribers per run and in total", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(startedInput("run_B"));
    bus.subscribe("run_A", recordingListener(), { afterSeq: 1 });
    bus.subscribe("run_A", recordingListener(), { afterSeq: 1 });
    bus.subscribe("run_B", recordingListener(), { afterSeq: 1 });

    expect([bus.subscriberCount("run_A"), bus.subscriberCount("run_B")]).toEqual([2, 1]);
    expect(bus.subscriberCount()).toBe(3);
    expect(bus.subscriberCount("run_unknown")).toBe(0);
  });
});

describe("close", () => {
  it("closes every subscriber with bus-closed, once, and rejects later use", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));
    bus.publish(startedInput("run_B"));
    const closes: EventStreamCloseReason[][] = [];
    for (const runId of ["run_A", "run_B"]) {
      const listener = recordingListener();
      closes.push(listener.closes);
      bus.subscribe(runId, listener, { afterSeq: 1 });
    }

    bus.close();
    bus.close();

    expect(closes).toEqual([["bus-closed"], ["bus-closed"]]);
    expect(bus.subscriberCount()).toBe(0);
    expect(() => bus.publish(deltaInput("run_A"))).toThrow(EventBusError);
    expect(() => bus.subscribe("run_A", recordingListener())).toThrow(EventBusError);
    try {
      bus.publish(deltaInput("run_A"));
    } catch (error) {
      expect(error).toMatchObject({ code: "bus_closed" });
    }
  });

  it("reports invalid input as invalid_event even on a closed bus", () => {
    const { bus } = createBus();
    bus.close();

    expect(() => bus.publish({} as never)).toThrow(
      expect.objectContaining({ code: "invalid_event" }),
    );
  });
});

describe("no leaks", () => {
  it("ends with no subscribers after 10_000 subscribe and unsubscribe cycles", () => {
    const { bus } = createBus();
    bus.publish(startedInput("run_A"));

    for (let cycle = 0; cycle < 10_000; cycle += 1) {
      subscribedOf(
        bus.subscribe("run_A", recordingListener(), { afterSeq: 1 }),
      ).subscription.unsubscribe();
    }

    expect(bus.subscriberCount()).toBe(0);
  });

  it("ends with no subscribers after 10_000 subscribe and terminal cycles", () => {
    const { bus } = createBus();

    for (let cycle = 0; cycle < 10_000; cycle += 1) {
      const runId = `run_${String(cycle)}`;
      bus.publish(startedInput(runId));
      bus.subscribe(runId, recordingListener(), { afterSeq: 1 });
      bus.publish(completedInput(runId));
    }

    expect(bus.subscriberCount()).toBe(0);
  });
});
