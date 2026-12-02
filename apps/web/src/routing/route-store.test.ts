import { describe, expect, it, vi } from "vitest";
import { createRouteStore } from "./route-store.js";

const ID = "conv_ABC123def456";
const OTHER_ID = "conv_ZZZ999";

/** A real jsdom window whose location starts at `path`. */
function windowAt(path: string): Window {
  window.history.replaceState(null, "", path);
  return window;
}

describe("createRouteStore", () => {
  it("starts from the current location", () => {
    const store = createRouteStore(windowAt(`/c/${ID}`), "/");

    expect(store.getSnapshot()).toEqual({
      route: { kind: "conversation", id: ID },
      navigationId: 0,
    });
  });

  it("returns a stable snapshot object between changes", () => {
    const store = createRouteStore(windowAt("/"), "/");

    expect(store.getSnapshot()).toBe(store.getSnapshot());
  });

  describe("navigate", () => {
    it("pushes a history entry, bumps navigationId and notifies", () => {
      const win = windowAt("/");
      const store = createRouteStore(win, "/");
      const listener = vi.fn();
      store.subscribe(listener);
      const lengthBefore = win.history.length;

      store.navigate({ kind: "conversation", id: ID });

      expect(win.location.pathname).toBe(`/c/${ID}`);
      expect(win.history.length).toBe(lengthBefore + 1);
      expect(store.getSnapshot()).toEqual({
        route: { kind: "conversation", id: ID },
        navigationId: 1,
      });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("replaces the entry without a new history length and keeps navigationId", () => {
      const win = windowAt("/");
      const store = createRouteStore(win, "/");
      const lengthBefore = win.history.length;
      const before = store.getSnapshot();

      store.navigate({ kind: "conversation", id: ID }, { replace: true });

      expect(win.location.pathname).toBe(`/c/${ID}`);
      expect(win.history.length).toBe(lengthBefore);
      const after = store.getSnapshot();
      expect(after.route).toEqual({ kind: "conversation", id: ID });
      expect(after.navigationId).toBe(before.navigationId);
      expect(after).not.toBe(before);
    });

    it("does nothing for the current path", () => {
      const win = windowAt(`/c/${ID}`);
      const store = createRouteStore(win, "/");
      const listener = vi.fn();
      store.subscribe(listener);
      const before = store.getSnapshot();
      const lengthBefore = win.history.length;

      store.navigate({ kind: "conversation", id: ID });
      store.navigate({ kind: "conversation", id: ID }, { replace: true });

      expect(store.getSnapshot()).toBe(before);
      expect(win.history.length).toBe(lengthBefore);
      expect(listener).not.toHaveBeenCalled();
    });

    it("respects the base path", () => {
      const win = windowAt("/anton/");
      const store = createRouteStore(win, "/anton/");

      store.navigate({ kind: "conversation", id: ID });

      expect(win.location.pathname).toBe(`/anton/c/${ID}`);
    });
  });

  describe("popstate", () => {
    it("follows back and forward, bumping navigationId each time", async () => {
      const win = windowAt("/");
      const store = createRouteStore(win, "/");
      const listener = vi.fn();
      store.subscribe(listener);
      store.navigate({ kind: "conversation", id: ID });
      store.navigate({ kind: "conversation", id: OTHER_ID });

      await goBack(win);
      expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: ID });
      expect(store.getSnapshot().navigationId).toBe(3);

      await goBack(win);
      expect(store.getSnapshot().route).toEqual({ kind: "home" });
      expect(store.getSnapshot().navigationId).toBe(4);
      expect(listener).toHaveBeenCalledTimes(4);
    });

    it("ignores a popstate whose route did not change, such as a fragment navigation", () => {
      const win = windowAt(`/c/${ID}`);
      const store = createRouteStore(win, "/");
      const listener = vi.fn();
      store.subscribe(listener);
      const before = store.getSnapshot();

      win.history.replaceState(null, "", `/c/${ID}#main-content`);
      win.dispatchEvent(new PopStateEvent("popstate"));

      expect(store.getSnapshot()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
    });

    it("maps an unknown location to not_found", () => {
      const win = windowAt("/");
      const store = createRouteStore(win, "/");
      store.subscribe(() => undefined);

      win.history.replaceState(null, "", "/nowhere");
      win.dispatchEvent(new PopStateEvent("popstate"));

      expect(store.getSnapshot().route).toEqual({ kind: "not_found" });
    });
  });

  describe("base path", () => {
    it.each(["/", "/anton/", "/anton", "/a/b/", "/a-b_c.d/"])("accepts %s", (basePath) => {
      expect(() => createRouteStore(windowAt("/"), basePath)).not.toThrow();
    });

    it.each(["./", "", "anton/", "//evil.com/", "https://x/", "/a//b/", "/a\\b/", "/../"])(
      "rejects %j with a clear error",
      (basePath) => {
        expect(() => createRouteStore(windowAt("/"), basePath)).toThrow(/base path/i);
      },
    );

    it("treats /anton like /anton/", () => {
      const win = windowAt("/anton/");
      const store = createRouteStore(win, "/anton");

      store.navigate({ kind: "conversation", id: ID });

      expect(win.location.pathname).toBe(`/anton/c/${ID}`);
    });
  });

  describe("subscribe", () => {
    it("listens to popstate only while subscribed and leaves no listener behind", () => {
      const win = windowAt("/");
      const add = vi.spyOn(win, "addEventListener");
      const remove = vi.spyOn(win, "removeEventListener");
      const store = createRouteStore(win, "/");
      expect(add).not.toHaveBeenCalled();

      const unsubscribeA = store.subscribe(() => undefined);
      const unsubscribeB = store.subscribe(() => undefined);
      expect(add).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith("popstate", expect.any(Function));

      unsubscribeA();
      expect(remove).not.toHaveBeenCalled();
      unsubscribeB();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
      vi.restoreAllMocks();
    });

    it("catches up with a location change made before the first subscription", () => {
      const win = windowAt("/");
      const store = createRouteStore(win, "/");
      win.history.replaceState(null, "", `/c/${ID}`);

      store.subscribe(() => undefined);

      // useSyncExternalStore reads the snapshot again after subscribing, so no call is needed.
      expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: ID });
    });

    it("does not notify an unsubscribed listener, and unsubscribing twice is safe", () => {
      const win = windowAt("/");
      const store = createRouteStore(win, "/");
      const listener = vi.fn();
      const unsubscribe = store.subscribe(listener);

      unsubscribe();
      unsubscribe();
      store.navigate({ kind: "conversation", id: ID });

      expect(listener).not.toHaveBeenCalled();
    });
  });
});

function goBack(win: Window): Promise<void> {
  return new Promise((resolve) => {
    win.addEventListener(
      "popstate",
      () => {
        resolve();
      },
      { once: true },
    );
    win.history.back();
  });
}
