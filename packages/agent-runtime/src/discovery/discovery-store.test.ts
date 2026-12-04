import { describe, expect, it } from "vitest";
import {
  MAX_DISCOVERED_PER_RUN,
  MAX_TRACKED_RUNS,
  createDiscoveryStore,
} from "./discovery-store.js";

describe("createDiscoveryStore", () => {
  it("returns an empty list for an unknown run and never throws on end", () => {
    const store = createDiscoveryStore();
    expect(store.discovered("run_x")).toEqual([]);
    expect(() => {
      store.end("run_x");
    }).not.toThrow();
  });

  it("lists the most recently recorded ids first", () => {
    const store = createDiscoveryStore();
    store.record("run_1", ["a", "b"]);
    store.record("run_1", ["c"]);
    expect(store.discovered("run_1")).toEqual(["c", "a", "b"]);
  });

  it("moves a re-recorded id to the front without duplicating it", () => {
    const store = createDiscoveryStore();
    store.record("run_1", ["a", "b", "c"]);
    store.record("run_1", ["c"]);
    expect(store.discovered("run_1")).toEqual(["c", "a", "b"]);
  });

  it("evicts the oldest ids beyond the per-run limit", () => {
    const store = createDiscoveryStore();
    for (let index = 0; index < MAX_DISCOVERED_PER_RUN + 3; index += 1) {
      store.record("run_1", [`tool_${String(index)}`]);
    }
    const found = store.discovered("run_1");
    expect(found).toHaveLength(MAX_DISCOVERED_PER_RUN);
    expect(found[0]).toBe(`tool_${String(MAX_DISCOVERED_PER_RUN + 2)}`);
    expect(found).not.toContain("tool_0");
  });

  it("keeps runs apart and forgets an ended run", () => {
    const store = createDiscoveryStore();
    store.record("run_1", ["a"]);
    store.record("run_2", ["b"]);
    store.end("run_1");
    expect(store.discovered("run_1")).toEqual([]);
    expect(store.discovered("run_2")).toEqual(["b"]);
  });

  it("tracks a bounded number of runs and drops the oldest", () => {
    const store = createDiscoveryStore();
    for (let index = 0; index <= MAX_TRACKED_RUNS; index += 1) {
      store.record(`run_${String(index)}`, ["a"]);
    }
    expect(store.discovered("run_0")).toEqual([]);
    expect(store.discovered("run_1")).toEqual(["a"]);
    expect(store.discovered(`run_${String(MAX_TRACKED_RUNS)}`)).toEqual(["a"]);
  });

  it("returns copies that do not change the store", () => {
    const store = createDiscoveryStore();
    store.record("run_1", ["a"]);
    (store.discovered("run_1") as string[]).push("evil");
    expect(store.discovered("run_1")).toEqual(["a"]);
  });
});
