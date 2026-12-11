import { MAX_SYNC_CURSOR_VALUE_CHARS, RepositoryError } from "@anton/domain";
import type { SyncCursor, SyncCursorStore } from "@anton/domain";
import { describe, expect, it } from "vitest";

const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";

function cursor(overrides: Partial<SyncCursor> = {}): SyncCursor {
  return {
    integrationId: "telegram",
    cursorName: "updates",
    cursorValue: "12345",
    updatedAt: AT,
    ...overrides,
  };
}

/** One behavior for every implementation of the sync cursor store (ADR-0056). */
export function runSyncCursorStoreContract(name: string, create: () => SyncCursorStore): void {
  describe(`SyncCursorStore (${name})`, () => {
    it("starts empty and returns what was set", () => {
      const store = create();
      expect(store.get("telegram", "updates")).toBeUndefined();
      store.set(cursor());
      expect(store.get("telegram", "updates")).toEqual(cursor());
    });

    it("upserts the same key and keeps cursors of other integrations apart", () => {
      const store = create();
      store.set(cursor());
      store.set(cursor({ cursorValue: "12346", updatedAt: LATER }));
      store.set(cursor({ integrationId: "homeassistant", cursorValue: "9" }));
      expect(store.get("telegram", "updates")).toMatchObject({
        cursorValue: "12346",
        updatedAt: LATER,
      });
      expect(store.get("homeassistant", "updates")?.cursorValue).toBe("9");
    });

    it("lists one integration's cursors sorted by name", () => {
      const store = create();
      store.set(cursor({ cursorName: "zeta" }));
      store.set(cursor({ cursorName: "alpha" }));
      store.set(cursor({ integrationId: "other" }));
      expect(store.list("telegram").map((row) => row.cursorName)).toEqual(["alpha", "zeta"]);
    });

    it("removes one cursor and says whether it existed", () => {
      const store = create();
      store.set(cursor());
      expect(store.delete("telegram", "updates")).toBe(true);
      expect(store.delete("telegram", "updates")).toBe(false);
      expect(store.get("telegram", "updates")).toBeUndefined();
    });

    it("refuses malformed cursors with a fixed code and never echoes the value", () => {
      const store = create();
      const secret = "tok-secret-canary";
      const bad = [
        cursor({ cursorValue: "" }),
        cursor({ cursorValue: "has space" }),
        cursor({ cursorValue: "line\nbreak" }),
        cursor({ cursorValue: "x".repeat(MAX_SYNC_CURSOR_VALUE_CHARS + 1) }),
        cursor({ cursorValue: `${secret}‮` }),
        cursor({ integrationId: "Bad Id" }),
        cursor({ cursorName: "Bad-Name" }),
        cursor({ updatedAt: "yesterday" }),
      ];
      for (const row of bad) {
        let caught: unknown;
        try {
          store.set(row);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(RepositoryError);
        expect((caught as RepositoryError).code).toBe("invalid_sync_cursor");
        expect(String(caught)).not.toContain(secret);
      }
      expect(store.list("telegram")).toEqual([]);
    });

    it("accepts a value at the size limit", () => {
      const store = create();
      const value = "a".repeat(MAX_SYNC_CURSOR_VALUE_CHARS);
      store.set(cursor({ cursorValue: value }));
      expect(store.get("telegram", "updates")?.cursorValue).toBe(value);
    });
  });
}
