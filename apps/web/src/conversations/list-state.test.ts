import type { ConversationDto } from "@anton/shared";
import { describe, expect, it } from "vitest";
import { conversationDto } from "../testing/chat-fixtures.js";
import {
  appendPage,
  applyOverrides,
  compareListOrder,
  initialListState,
  insertSorted,
  listReducer,
  MAX_REMOVED_KEYS,
  mergeFirstPage,
  type ListState,
} from "./list-state.js";

/** Higher `rank` sorts first: it is the newer `updatedAt`. */
function item(id: string, rank: number, title = id): ConversationDto {
  const updatedAt = `2026-01-01T00:00:${String(rank).padStart(2, "0")}.000Z`;
  return conversationDto({ id, title, updatedAt });
}

function ids(items: readonly ConversationDto[]): string[] {
  return items.map((entry) => entry.id);
}

const A = item("conv_A", 50);
const B = item("conv_B", 40);
const C = item("conv_C", 30);
const D = item("conv_D", 20);
const E = item("conv_E", 10);

describe("compareListOrder", () => {
  it("puts the newer updatedAt first", () => {
    expect(compareListOrder(A, B)).toBeLessThan(0);
    expect(compareListOrder(B, A)).toBeGreaterThan(0);
  });

  it("breaks a tie by id, descending", () => {
    const low = item("conv_1", 5);
    const high = item("conv_2", 5);
    expect(compareListOrder(high, low)).toBeLessThan(0);
    expect(compareListOrder(low, high)).toBeGreaterThan(0);
    expect(compareListOrder(low, low)).toBe(0);
  });
});

describe("mergeFirstPage", () => {
  it("keeps the older pages already loaded and the old cursor", () => {
    const prev = { items: [A, B, C, D], cursor: "cur_old" };
    const merged = mergeFirstPage(prev, { items: [A, B], nextCursor: "cur_page" });
    expect(ids(merged.items)).toEqual(["conv_A", "conv_B", "conv_C", "conv_D"]);
    expect(merged.cursor).toBe("cur_old");
  });

  it("takes the page cursor when nothing older is kept", () => {
    const prev = { items: [A, B], cursor: "cur_old" };
    const merged = mergeFirstPage(prev, { items: [A, B], nextCursor: "cur_page" });
    expect(ids(merged.items)).toEqual(["conv_A", "conv_B"]);
    expect(merged.cursor).toBe("cur_page");
  });

  it("takes an item that moved up from the page and does not repeat it in the tail", () => {
    const prev = { items: [A, B, C, D], cursor: "cur_old" };
    const movedD = item("conv_D", 60, "D moved");
    const merged = mergeFirstPage(prev, { items: [movedD, A], nextCursor: "cur_page" });
    expect(ids(merged.items)).toEqual(["conv_D", "conv_A", "conv_B", "conv_C"]);
    expect(merged.items[0]?.title).toBe("D moved");
    expect(merged.cursor).toBe("cur_old");
  });

  it("drops an item of the covered range that the page no longer has", () => {
    const prev = { items: [A, B, C, D], cursor: "cur_old" };
    const merged = mergeFirstPage(prev, { items: [A, C], nextCursor: "cur_page" });
    expect(ids(merged.items)).toEqual(["conv_A", "conv_C", "conv_D"]);
  });

  it("keeps a tail item that ties with the page's last updatedAt but has a lower id", () => {
    const high = item("conv_2", 5);
    const low = item("conv_1", 5);
    const merged = mergeFirstPage(
      { items: [high, low], cursor: "cur_old" },
      { items: [high], nextCursor: "cur_page" },
    );
    expect(ids(merged.items)).toEqual(["conv_2", "conv_1"]);
    expect(merged.cursor).toBe("cur_old");
  });

  it("shows an empty page as an empty list", () => {
    const merged = mergeFirstPage(
      { items: [A, B], cursor: "cur_old" },
      { items: [], nextCursor: null },
    );
    expect(merged).toEqual({ items: [], cursor: null });
  });

  it("fills an empty list from the page", () => {
    const merged = mergeFirstPage(
      { items: [], cursor: null },
      { items: [A, B], nextCursor: "cur_page" },
    );
    expect(ids(merged.items)).toEqual(["conv_A", "conv_B"]);
    expect(merged.cursor).toBe("cur_page");
  });

  it("trusts a page that ends the list: older loaded items are gone", () => {
    const merged = mergeFirstPage(
      { items: [A, B, C, D], cursor: "cur_old" },
      { items: [A], nextCursor: null },
    );
    expect(ids(merged.items)).toEqual(["conv_A"]);
    expect(merged.cursor).toBeNull();
  });

  it("keeps a fully loaded list complete when the refreshed page has a next page", () => {
    const merged = mergeFirstPage(
      { items: [A, B, C], cursor: null },
      { items: [A], nextCursor: "cur_page" },
    );
    expect(ids(merged.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(merged.cursor).toBeNull();
  });

  it("is a total function: it does not change its input", () => {
    const prev = { items: [A, B, C], cursor: "cur_old" };
    const snapshot = structuredClone(prev);
    mergeFirstPage(prev, { items: [B], nextCursor: "cur_page" });
    expect(prev).toEqual(snapshot);
  });
});

describe("appendPage", () => {
  it("skips an id that is already loaded", () => {
    expect(ids(appendPage([A, B], { items: [B, C], nextCursor: null }))).toEqual([
      "conv_A",
      "conv_B",
      "conv_C",
    ]);
  });
});

describe("insertSorted", () => {
  it("inserts inside the range", () => {
    expect(ids(insertSorted([A, C], B, true))).toEqual(["conv_A", "conv_B", "conv_C"]);
  });

  it("inserts at the front", () => {
    expect(ids(insertSorted([B, C], A, true))).toEqual(["conv_A", "conv_B", "conv_C"]);
  });

  it("appends at the end when the list is complete", () => {
    expect(ids(insertSorted([A, B], C, false))).toEqual(["conv_A", "conv_B", "conv_C"]);
  });

  it("does not insert an item past the last loaded one while more pages exist", () => {
    expect(ids(insertSorted([A, B], E, true))).toEqual(["conv_A", "conv_B"]);
  });

  it("orders a tie by id, descending", () => {
    const first = item("conv_9", 30);
    const second = item("conv_1", 30);
    expect(ids(insertSorted([A, first, D], second, true))).toEqual([
      "conv_A",
      "conv_9",
      "conv_1",
      "conv_D",
    ]);
  });

  it("replaces an item with the same id", () => {
    const updated = item("conv_B", 55, "newer");
    expect(ids(insertSorted([A, B, C], updated, true))).toEqual(["conv_B", "conv_A", "conv_C"]);
  });

  it("puts an item into an empty list", () => {
    expect(ids(insertSorted([], A, true))).toEqual(["conv_A"]);
  });
});

describe("applyOverrides", () => {
  it("returns the same array without overrides", () => {
    const items = [A, B];
    expect(applyOverrides(items, new Map())).toBe(items);
  });

  it("shows the override title and leaves other items untouched", () => {
    const shown = applyOverrides([A, B], new Map([["conv_B", "Mine"]]));
    expect(shown[0]).toBe(A);
    expect(shown[1]?.title).toBe("Mine");
  });

  it("ignores an override for an id that is not loaded", () => {
    expect(applyOverrides([A], new Map([["conv_X", "Mine"]]))).toEqual([A]);
  });
});

describe("listReducer", () => {
  const ready: ListState = {
    ...initialListState,
    status: "ready",
    items: [A, B, C],
    cursor: "cur_1",
  };

  it("moves to ready with the first page", () => {
    const next = listReducer(initialListState, {
      type: "firstPageLoaded",
      page: { items: [A], nextCursor: null },
    });
    expect(next.status).toBe("ready");
    expect(ids(next.items)).toEqual(["conv_A"]);
  });

  it("fails only a list that has nothing yet", () => {
    expect(listReducer(initialListState, { type: "firstLoadFailed" }).status).toBe("error");
    expect(listReducer(ready, { type: "firstLoadFailed" })).toBe(ready);
  });

  it("goes back to loading on a retry", () => {
    const failed = listReducer(initialListState, { type: "firstLoadFailed" });
    expect(listReducer(failed, { type: "loadStarted" }).status).toBe("loading");
    expect(listReducer(ready, { type: "loadStarted" })).toBe(ready);
  });

  it("appends a loaded page and takes its cursor", () => {
    const loading = listReducer(ready, { type: "loadMoreStarted" });
    const next = listReducer(loading, {
      type: "loadMoreSucceeded",
      requestedCursor: "cur_1",
      page: { items: [D], nextCursor: "cur_2" },
    });
    expect(ids(next.items)).toEqual(["conv_A", "conv_B", "conv_C", "conv_D"]);
    expect(next.cursor).toBe("cur_2");
    expect(next.isLoadingMore).toBe(false);
  });

  it("ignores a page that continues from a cursor a refresh replaced", () => {
    const next = listReducer(
      { ...ready, isLoadingMore: true },
      {
        type: "loadMoreSucceeded",
        requestedCursor: "cur_stale",
        page: { items: [D], nextCursor: "cur_2" },
      },
    );
    expect(ids(next.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(next.cursor).toBe("cur_1");
    expect(next.isLoadingMore).toBe(false);
  });

  it("marks a failed load-more without losing items, and clears it on the next try", () => {
    const failed = listReducer(listReducer(ready, { type: "loadMoreStarted" }), {
      type: "loadMoreFailed",
    });
    expect(failed.loadMoreFailed).toBe(true);
    expect(failed.isLoadingMore).toBe(false);
    expect(ids(failed.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(listReducer(failed, { type: "loadMoreStarted" }).loadMoreFailed).toBe(false);
  });

  it("sets and clears an override", () => {
    const set = listReducer(ready, { type: "titleOverridden", id: "conv_B", title: "Mine" });
    expect(set.overrides.get("conv_B")).toBe("Mine");
    expect(ready.overrides.size).toBe(0);
    expect(listReducer(set, { type: "overrideCleared", id: "conv_B" }).overrides.size).toBe(0);
  });

  it("replaces a renamed item in place and drops its override", () => {
    const set = listReducer(ready, { type: "titleOverridden", id: "conv_B", title: "Mine" });
    const renamed = { ...B, title: "Mine" };
    const next = listReducer(set, { type: "renamed", conversation: renamed });
    expect(ids(next.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(next.items[1]).toBe(renamed);
    expect(next.overrides.size).toBe(0);
  });

  it("removes an item", () => {
    expect(ids(listReducer(ready, { type: "removed", id: "conv_B" }).items)).toEqual([
      "conv_A",
      "conv_C",
    ]);
  });

  describe("restoring the last loaded row", () => {
    // Two pages loaded (A..D), the cursor points after D, and more pages exist.
    const twoPages: ListState = {
      ...initialListState,
      status: "ready",
      items: [A, B, C, D],
      cursor: "cur_after_D",
    };
    const archivedLast = listReducer(twoPages, { type: "removed", id: "conv_D" });

    it("puts the row back in place and keeps the cursor, although more pages exist", () => {
      const restored = listReducer(archivedLast, { type: "restored", conversation: D });
      expect(ids(restored.items)).toEqual(["conv_A", "conv_B", "conv_C", "conv_D"]);
      expect(restored.cursor).toBe("cur_after_D");
      expect(restored.removedKeys.size).toBe(0);
    });

    it("does not duplicate the row after the refresh that follows", () => {
      const restored = listReducer(archivedLast, { type: "restored", conversation: D });
      const refreshed = listReducer(restored, {
        type: "firstPageLoaded",
        page: { items: [A, B], nextCursor: "cur_page" },
      });
      expect(ids(refreshed.items)).toEqual(["conv_A", "conv_B", "conv_C", "conv_D"]);
      expect(refreshed.cursor).toBe("cur_after_D");
    });

    it("keeps skipping a row that was never loaded", () => {
      const restored = listReducer(archivedLast, { type: "restored", conversation: E });
      expect(ids(restored.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
    });

    it("forgets the tombstone when a refresh replaced the cursor", () => {
      const refreshed = listReducer(archivedLast, {
        type: "firstPageLoaded",
        page: { items: [A, B, C], nextCursor: "cur_new" },
      });
      expect(refreshed.cursor).toBe("cur_new");
      expect(refreshed.removedKeys.size).toBe(0);
      const restored = listReducer(refreshed, { type: "restored", conversation: D });
      expect(ids(restored.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
    });

    it("keeps the tombstone while a refresh keeps the cursor", () => {
      const refreshed = listReducer(archivedLast, {
        type: "firstPageLoaded",
        page: { items: [A, B], nextCursor: "cur_page" },
      });
      expect(refreshed.cursor).toBe("cur_after_D");
      expect(refreshed.removedKeys.has("conv_D")).toBe(true);
    });

    it("does not tombstone an id that was not loaded", () => {
      const next = listReducer(twoPages, { type: "removed", id: "conv_X" });
      expect(next.removedKeys.size).toBe(0);
    });

    it("bounds the tombstones, dropping the oldest", () => {
      const many = Array.from({ length: MAX_REMOVED_KEYS + 5 }, (_, index) =>
        item(`conv_${String(index).padStart(3, "0")}`, 59 - (index % 59)),
      );
      let state: ListState = { ...twoPages, items: many };
      for (const entry of many) state = listReducer(state, { type: "removed", id: entry.id });
      expect(state.removedKeys.size).toBe(MAX_REMOVED_KEYS);
      expect(state.removedKeys.has("conv_000")).toBe(false);
      expect(state.removedKeys.has(many.at(-1)?.id ?? "")).toBe(true);
    });
  });

  it("restores an item inside the loaded range and skips one past it", () => {
    const inside = listReducer({ ...ready, items: [A, C] }, { type: "restored", conversation: B });
    expect(ids(inside.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
    const outside = listReducer(ready, { type: "restored", conversation: E });
    expect(ids(outside.items)).toEqual(["conv_A", "conv_B", "conv_C"]);
  });
});
