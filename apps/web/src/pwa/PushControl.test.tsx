import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { PushControl } from "./PushControl.js";
import {
  decodeApplicationServerKey,
  needsInstalledApp,
  toSubscriptionRequest,
  type PushEnv,
  type PushPermission,
} from "./push-client.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const PUBLIC_KEY = `B${"A".repeat(86)}`;
const SUBSCRIPTION = {
  endpoint: "https://fcm.googleapis.com/send/abc",
  keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) },
};

function fakeEnv(initial: PushPermission = "default", subscribed = false) {
  let permission = initial;
  let current: unknown = subscribed ? { toJSON: () => SUBSCRIPTION } : null;
  const calls = { request: 0, subscribe: 0, unsubscribe: 0 };
  const env: PushEnv = {
    supported: true,
    permission: () => permission,
    requestPermission: () => {
      calls.request += 1;
      permission = "granted";
      return Promise.resolve(permission);
    },
    current: () => Promise.resolve(current),
    subscribe: () => {
      calls.subscribe += 1;
      current = { toJSON: () => SUBSCRIPTION };
      return Promise.resolve(current);
    },
    unsubscribe: () => {
      calls.unsubscribe += 1;
      current = null;
      return Promise.resolve(true);
    },
  };
  return { env, calls };
}

function view(env: PushEnv, overrides: Parameters<typeof createFakeApiClient>[1] = {}) {
  const client = createFakeApiClient(undefined, {
    getPushConfig: () => Promise.resolve({ enabled: true, publicKey: PUBLIC_KEY }),
    ...overrides,
  });
  return render(
    <ApiProvider client={client}>
      <PushControl env={env} />
    </ApiProvider>,
  );
}

describe("PushControl", () => {
  it("asks for permission only after the click, then registers the device", async () => {
    const { env, calls } = fakeEnv();
    const register = vi.fn().mockResolvedValue({ id: "psb_1" });
    view(env, { registerPushSubscription: register });
    const button = await screen.findByRole("button", { name: "Enable push on this device" });
    expect(calls.request).toBe(0);
    fireEvent.click(button);
    await waitFor(() => {
      expect(register).toHaveBeenCalledWith(SUBSCRIPTION);
    });
    expect(calls.request).toBe(1);
    expect(localStorage.getItem("anton.push.subscriptionId")).toBe("psb_1");
    expect(
      await screen.findByRole("button", { name: "Turn off push on this device" }),
    ).toBeTruthy();
  });

  it("turning it off removes the server row and the browser subscription", async () => {
    const { env, calls } = fakeEnv("granted", true);
    localStorage.setItem("anton.push.subscriptionId", "psb_9");
    const remove = vi.fn().mockResolvedValue({ ok: true });
    view(env, { removePushSubscription: remove });
    fireEvent.click(await screen.findByRole("button", { name: "Turn off push on this device" }));
    await waitFor(() => {
      expect(remove).toHaveBeenCalledWith("psb_9");
    });
    expect(calls.unsubscribe).toBe(1);
    expect(await screen.findByRole("button", { name: "Enable push on this device" })).toBeTruthy();
  });

  it("does not subscribe when permission is refused", async () => {
    const { env, calls } = fakeEnv();
    env.requestPermission = () => Promise.resolve("denied");
    view(env);
    fireEvent.click(await screen.findByRole("button", { name: "Enable push on this device" }));
    expect(calls.subscribe).toBe(0);
  });

  it("shows the Home Screen hint on iOS outside the installed app, with no button", async () => {
    vi.spyOn(globalThis.navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
    );
    const { env } = fakeEnv();
    view(env);
    expect((await screen.findByRole("status")).textContent).toContain("Home Screen");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    [
      "server off",
      { getPushConfig: () => Promise.resolve({ enabled: false } as const) },
      "not set up",
    ],
  ])("explains %s without a button", async (_name, overrides, text) => {
    const { env } = fakeEnv();
    view(env, overrides);
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain(text);
    });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("explains a blocked permission and an unsupported browser", async () => {
    const blocked = fakeEnv("denied");
    view(blocked.env);
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("blocked");
    });
    cleanup();
    const unsupported = fakeEnv();
    view({ ...unsupported.env, supported: false });
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("cannot receive");
    });
  });

  it("shows a plain error when registration fails", async () => {
    const { env } = fakeEnv();
    view(env, { registerPushSubscription: () => Promise.reject(new Error("boom")) });
    fireEvent.click(await screen.findByRole("button", { name: "Enable push on this device" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not change");
  });
});

describe("push client helpers", () => {
  it("decodes the VAPID key and detects the iOS install requirement", () => {
    expect(decodeApplicationServerKey(PUBLIC_KEY)).toHaveLength(65);
    const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)";
    expect(needsInstalledApp(ios, false)).toBe(true);
    expect(needsInstalledApp(ios, true)).toBe(false);
    expect(needsInstalledApp("Mozilla/5.0 (Macintosh)", false)).toBe(false);
  });

  it("only passes on a well-formed browser subscription", () => {
    expect(toSubscriptionRequest({ toJSON: () => SUBSCRIPTION })).toEqual(SUBSCRIPTION);
    expect(toSubscriptionRequest({ toJSON: () => ({ endpoint: "x", keys: {} }) })).toBeNull();
    expect(toSubscriptionRequest(null)).toBeNull();
    expect(toSubscriptionRequest({ ...SUBSCRIPTION, extra: "x" })).toBeNull();
  });
});
