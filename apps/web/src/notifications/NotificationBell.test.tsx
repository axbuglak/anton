import type { ApiClient, NotificationStreamOptions } from "@anton/api-client";
import type { NotificationDto, NotificationStreamEvent } from "@anton/shared";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { renderWithRouter } from "../testing/render-with-router.js";
import { NotificationBell } from "./NotificationBell.js";
import {
  NotificationsProvider,
  applyStreamEvent,
  mergeNotifications,
} from "./NotificationsProvider.js";

afterEach(cleanup);

function dto(id: string, seq: number, overrides: Partial<NotificationDto> = {}): NotificationDto {
  return {
    id,
    seq,
    kind: "reminder",
    title: `Title ${id}`,
    body: "",
    link: null,
    occurrences: 1,
    createdAt: "2026-12-10T09:55:00.000Z",
    updatedAt: "2026-12-10T09:55:00.000Z",
    read: false,
    ...overrides,
  };
}

/** A stream the test feeds by hand. */
function pushableStream() {
  const queue: NotificationStreamEvent[] = [];
  let wake: (() => void) | undefined;
  return {
    push(event: NotificationStreamEvent) {
      queue.push(event);
      wake?.();
    },
    stream: async function* (options?: NotificationStreamOptions) {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve, reject) => {
          wake = resolve;
          options?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }
    },
  };
}

function shell(overrides: Partial<ApiClient>) {
  const client = createFakeApiClient(undefined, overrides);
  return renderWithRouter(
    <ApiProvider client={client}>
      <NotificationsProvider>
        <NotificationBell />
      </NotificationsProvider>
    </ApiProvider>,
  );
}

describe("NotificationBell", () => {
  it("shows the server's unread count in the accessible name and opens a labelled list", async () => {
    shell({
      listNotifications: () =>
        Promise.resolve({
          items: [dto("ntf_1", 2), dto("ntf_2", 1, { read: true })],
          unreadCount: 1,
          hasMore: false,
        }),
    });
    const bell = await screen.findByRole("button", { name: "Notifications, 1 unread" });
    expect(bell.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(bell);
    expect(bell.getAttribute("aria-expanded")).toBe("true");
    const region = await screen.findByRole("region", { name: "Notifications" });
    expect(region.textContent).toContain("Title ntf_1");
    expect(region.textContent).toContain("Unread: ");
  });

  it("shows no count when nothing is unread", async () => {
    shell({});
    const bell = await screen.findByRole("button", { name: "Notifications" });
    expect(bell.textContent).not.toMatch(/\d/);
  });

  it("renders every untrusted text as plain text, never as HTML", async () => {
    shell({
      listNotifications: () =>
        Promise.resolve({
          items: [
            dto("ntf_1", 1, {
              title: "<img src=x onerror=alert(1)>",
              body: "<script>alert(2)</script> **bold**",
            }),
          ],
          unreadCount: 1,
          hasMore: false,
        }),
    });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    const region = await screen.findByRole("region", { name: "Notifications" });
    expect(region.querySelector("img, script, strong, b")).toBeNull();
    expect(region.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(region.textContent).toContain("**bold**");
  });

  it("a live event adds a new notification and a repeat updates its count in place", async () => {
    const live = pushableStream();
    shell({ streamNotifications: (options) => live.stream(options) });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    const first = dto("ntf_1", 1, { title: "Disk full" });
    act(() => {
      live.push({ change: "created", notification: first, unreadCount: 1 });
    });
    await screen.findByText("Disk full");
    expect(screen.getByRole("button", { name: "Notifications, 1 unread" })).toBeTruthy();
    act(() => {
      live.push({
        change: "updated",
        notification: { ...first, occurrences: 7 },
        unreadCount: 1,
      });
    });
    await screen.findByText(/\(7 times\)/);
    expect(screen.getAllByText("Disk full")).toHaveLength(1);
  });

  it("marks one and all as read from the server's answer", async () => {
    const markNotificationRead = vi.fn<ApiClient["markNotificationRead"]>((id) =>
      Promise.resolve({ notification: dto(id, 2, { read: true }), unreadCount: 1 }),
    );
    const markAllNotificationsRead = vi.fn<ApiClient["markAllNotificationsRead"]>(() =>
      Promise.resolve({ updated: 1, unreadCount: 0 }),
    );
    shell({
      listNotifications: () =>
        Promise.resolve({
          items: [dto("ntf_1", 2), dto("ntf_2", 1)],
          unreadCount: 2,
          hasMore: false,
        }),
      markNotificationRead,
      markAllNotificationsRead,
    });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Mark read: Title ntf_1" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Notifications, 1 unread" })).toBeTruthy();
    });
    expect(markNotificationRead).toHaveBeenCalledWith("ntf_1", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Notifications" })).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /^Mark read/ })).toBeNull();
  });

  it("a notification with an in-app link opens it, marks it read and closes the panel", async () => {
    const markNotificationRead = vi.fn<ApiClient["markNotificationRead"]>((id) =>
      Promise.resolve({ notification: dto(id, 1, { read: true }), unreadCount: 0 }),
    );
    const { store } = shell({
      listNotifications: () =>
        Promise.resolve({
          items: [
            dto("ntf_1", 1, {
              kind: "approval_needed",
              link: "/approvals",
              title: "Approval needed",
            }),
          ],
          unreadCount: 1,
          hasMore: false,
        }),
      markNotificationRead,
    });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    fireEvent.click(await screen.findByRole("link", { name: /Approval needed/ }));
    expect(store.getSnapshot().route).toEqual({ kind: "approvals" });
    expect(markNotificationRead).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Notifications" })).toBeNull();
  });

  it("an unknown or hostile link is shown as text, never as a link", async () => {
    shell({
      listNotifications: () =>
        Promise.resolve({
          items: [dto("ntf_1", 1, { link: "javascript:alert(1)", title: "Odd" })],
          unreadCount: 1,
          hasMore: false,
        }),
    });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    await screen.findByText("Odd");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("closes on Escape and returns focus to the bell", async () => {
    shell({});
    const bell = await screen.findByRole("button", { name: "Notifications" });
    fireEvent.click(bell);
    const region = await screen.findByRole("region", { name: "Notifications" });
    fireEvent.keyDown(region, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Notifications" })).toBeNull();
    expect(document.activeElement).toBe(bell);
  });

  it("says so when the list could not be loaded, and refreshes the list after a reconnect", async () => {
    const listNotifications = vi
      .fn<ApiClient["listNotifications"]>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue({ items: [dto("ntf_1", 1)], unreadCount: 1, hasMore: false });
    let reconnect: (() => void) | undefined;
    shell({
      listNotifications,
      streamNotifications: async function* (options) {
        reconnect = () => options?.onReconnect?.({ attempt: 1, delayMs: 0 });
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
        yield* [] as NotificationStreamEvent[];
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    await screen.findByText(/Could not refresh notifications/);
    await waitFor(() => {
      expect(reconnect).toBeDefined();
    });
    act(() => {
      reconnect?.();
    });
    await screen.findByText("Title ntf_1");
    expect(screen.queryByText(/Could not refresh notifications/)).toBeNull();
  });

  it("loads older notifications with the oldest seq as the cursor", async () => {
    const listNotifications = vi
      .fn<ApiClient["listNotifications"]>()
      .mockResolvedValueOnce({ items: [dto("ntf_2", 2)], unreadCount: 2, hasMore: true })
      .mockResolvedValueOnce({ items: [dto("ntf_1", 1)], unreadCount: 2, hasMore: false });
    shell({ listNotifications });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Load older" }));
    await screen.findByText("Title ntf_1");
    expect(listNotifications).toHaveBeenLastCalledWith(
      expect.objectContaining({ before: 2, limit: 20 }),
    );
  });

  it("renders nothing outside a provider", () => {
    const { container } = renderWithRouter(<NotificationBell />);
    expect(container.textContent).toBe("");
  });
});

describe("review fixes", () => {
  it("a stream frame that arrives while a list request is in flight is kept, and the stale answer cannot overwrite it", async () => {
    const live = pushableStream();
    let release: (() => void) | undefined;
    const old = dto("ntf_old", 1);
    const listNotifications = vi.fn<ApiClient["listNotifications"]>(
      () =>
        new Promise((resolve) => {
          release = () => {
            resolve({ items: [old], unreadCount: 1, hasMore: false });
          };
        }),
    );
    shell({ listNotifications, streamNotifications: (options) => live.stream(options) });
    fireEvent.click(screen.getByRole("button", { name: /Notifications/ }));
    // The list is still held. A frame arrives first and must not make the panel "loaded".
    act(() => {
      live.push({
        change: "created",
        notification: dto("ntf_new", 2, { title: "Fresh" }),
        unreadCount: 2,
      });
    });
    await screen.findByText("Fresh");
    expect(screen.queryByText("Nothing new.")).toBeNull();
    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    await screen.findByText("Title ntf_old");
    expect(screen.getByText("Fresh")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Notifications, 2 unread" })).toBeTruthy();
  });

  it("restarts a stream that ended, from Retry, and shows a stale marker on the bell", async () => {
    let calls = 0;
    const live = pushableStream();
    shell({
      streamNotifications: (options) => {
        calls += 1;
        if (calls === 1) {
          // eslint-disable-next-line require-yield
          return (async function* () {
            await Promise.resolve();
            throw new Error("401");
          })();
        }
        return live.stream(options);
      },
    });
    const bell = await screen.findByRole("button", { name: /may be out of date/ });
    fireEvent.click(bell);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(calls).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    });
    act(() => {
      live.push({ change: "created", notification: dto("ntf_9", 9), unreadCount: 1 });
    });
    await screen.findByText("Title ntf_9");
  });

  it("a failed mark shows an action error, not a stale list, and clears on the next success", async () => {
    const markNotificationRead = vi
      .fn<ApiClient["markNotificationRead"]>()
      .mockRejectedValueOnce(new Error("nope"))
      .mockImplementation((id) =>
        Promise.resolve({ notification: dto(id, 1, { read: true }), unreadCount: 0 }),
      );
    shell({
      listNotifications: () =>
        Promise.resolve({ items: [dto("ntf_1", 1)], unreadCount: 1, hasMore: false }),
      markNotificationRead,
    });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Mark read/ }));
    await screen.findByText(/Could not mark as read/);
    expect(screen.queryByText(/may be out of date/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Mark read/ }));
    await waitFor(() => {
      expect(screen.queryByText(/Could not mark as read/)).toBeNull();
    });
  });

  it("has no always-on live region for the count", async () => {
    const { container } = shell({
      listNotifications: () =>
        Promise.resolve({ items: [dto("ntf_1", 1)], unreadCount: 1, hasMore: false }),
    });
    await screen.findByRole("button", { name: "Notifications, 1 unread" });
    expect(container.querySelector("[aria-live]")).toBeNull();
  });

  it("keeps focus on the item after Mark read, and on the bell after a link opens", async () => {
    const { store } = shell({
      listNotifications: () =>
        Promise.resolve({
          items: [dto("ntf_1", 2, { link: "/approvals" }), dto("ntf_2", 1)],
          unreadCount: 2,
          hasMore: false,
        }),
      markNotificationRead: (id) =>
        Promise.resolve({ notification: dto(id, 1, { read: true }), unreadCount: 1 }),
    });
    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);
    const markButton = await screen.findByRole("button", { name: "Mark read: Title ntf_2" });
    markButton.focus();
    fireEvent.click(markButton);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Mark read: Title ntf_2" })).toBeNull();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.tagName).toBe("LI");
    fireEvent.click(screen.getByRole("link", { name: /Title ntf_1/ }));
    expect(store.getSnapshot().route).toEqual({ kind: "approvals" });
    expect(document.activeElement).toBe(bell);
  });

  it("hides Load older at the keep limit even when the server has more", async () => {
    const many = Array.from({ length: 200 }, (_, i) => dto(`ntf_${String(i)}`, 200 - i));
    shell({
      listNotifications: () => Promise.resolve({ items: many, unreadCount: 200, hasMore: true }),
    });
    fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
    await screen.findByText("Title ntf_0");
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull();
  });
});

describe("mergeNotifications", () => {
  it("sorts by seq, lets a higher seq win for one id, and stops at the keep limit", () => {
    const a = dto("ntf_a", 1);
    const merged = mergeNotifications([a], [{ ...a, seq: 5, occurrences: 2 }, dto("ntf_b", 3)]);
    expect(merged.map((item) => [item.id, item.seq])).toEqual([
      ["ntf_a", 5],
      ["ntf_b", 3],
    ]);
    // An older copy never replaces a newer one.
    expect(mergeNotifications(merged, [{ ...a, seq: 1 }])[0]?.seq).toBe(5);
    const many = Array.from({ length: 250 }, (_, i) => dto(`ntf_${String(i)}`, i + 1));
    expect(mergeNotifications(many, [])).toHaveLength(200);
  });
});

describe("applyStreamEvent", () => {
  it("moves a repeated record to the top without duplicating it and bounds the list", () => {
    const a = dto("ntf_a", 1);
    const b = dto("ntf_b", 2);
    const next = applyStreamEvent([b, a], {
      change: "updated",
      notification: { ...a, seq: 3, occurrences: 3 },
      unreadCount: 2,
    });
    expect(next.map((item) => item.id)).toEqual(["ntf_a", "ntf_b"]);
    const many = Array.from({ length: 300 }, (_, i) => dto(`ntf_${String(i)}`, i + 1));
    expect(
      applyStreamEvent(many, {
        change: "created",
        notification: dto("ntf_new", 999),
        unreadCount: 1,
      }),
    ).toHaveLength(200);
  });
});
