import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithRouter } from "../testing/render-with-router.js";
import { ConversationSidebar, type ConversationSidebarProps } from "./ConversationSidebar.js";
import {
  CONVERSATION_A,
  CONVERSATION_B,
  CONVERSATION_C,
  fakeList,
  fakeToasts,
} from "./fake-list.js";
import type { ActionResult, UseConversationListResult } from "./list-types.js";

afterEach(cleanup);

function setup(
  listOverrides: Partial<UseConversationListResult> = {},
  props: Partial<ConversationSidebarProps> = {},
  path = "/",
) {
  const list = fakeList(listOverrides);
  const toasts = fakeToasts();
  const handlers = { onGoHome: vi.fn(), onSelect: vi.fn() };
  const view = renderWithRouter(
    <ConversationSidebar
      list={list}
      activeConversationId={null}
      toasts={toasts.controller}
      {...handlers}
      {...props}
    />,
    { path },
  );
  return { list, toasts, ...handlers, ...view };
}

describe("ConversationSidebar", () => {
  it("lists the conversations with links and a New conversation link on top", () => {
    setup();

    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "New conversation",
      "Alpha plans",
      "Beta notes",
      "Gamma ideas",
    ]);
    expect(links[2]?.getAttribute("href")).toBe(`/c/${CONVERSATION_B.id}`);
  });

  it("adds no landmark and no live region", () => {
    const { container } = setup();

    expect(container.querySelector('nav, [role="status"], [role="alert"], [aria-live]')).toBeNull();
  });

  it("marks only the active conversation", () => {
    setup({}, { activeConversationId: CONVERSATION_B.id });

    const current = screen.getAllByRole("link").filter((link) => link.ariaCurrent === "page");
    expect(current.map((link) => link.textContent)).toEqual(["Beta notes"]);
  });

  it("shows a busy loading state", () => {
    const { container } = setup({ status: "loading", items: [] });

    expect(screen.getByText("Loading conversations…")).toBeDefined();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("shows the error with a Retry button", () => {
    const { list } = setup({ status: "error", items: [] });

    expect(screen.getByText("Could not load conversations.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(list.retry).toHaveBeenCalledTimes(1);
  });

  it("shows the empty state", () => {
    setup({ items: [] });

    expect(screen.getByText("No conversations yet")).toBeDefined();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("has no Load more button without more pages", () => {
    setup();

    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
  });

  it("loads more on click", () => {
    const { list } = setup({ hasMore: true });

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));

    expect(list.loadMore).toHaveBeenCalledTimes(1);
  });

  it("disables Load more while loading", () => {
    setup({ hasMore: true, isLoadingMore: true });

    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Loading…" });
    expect(button.disabled).toBe(true);
  });

  it("shows an inline failure and lets the same button retry", () => {
    const { list } = setup({ hasMore: true, loadMoreFailed: true });

    expect(screen.getByText("Could not load more. Try again.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(list.loadMore).toHaveBeenCalledTimes(1);
  });

  describe("New conversation", () => {
    it("calls onSelect from a conversation and goes home", () => {
      const { onSelect, store } = setup({}, {}, `/c/${CONVERSATION_A.id}`);

      fireEvent.click(screen.getByRole("link", { name: "New conversation" }));

      expect(store.getSnapshot().route).toEqual({ kind: "home" });
      expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it("calls onSelect when already at home", () => {
      const { onSelect } = setup();

      fireEvent.click(screen.getByRole("link", { name: "New conversation" }));

      expect(onSelect).toHaveBeenCalledTimes(1);
    });
  });

  it("calls onSelect when a conversation is opened", () => {
    const { onSelect, store } = setup();

    fireEvent.click(screen.getByRole("link", { name: /Gamma ideas/ }));

    expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: CONVERSATION_C.id });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("archives the open conversation, goes home and shows the Undo toast", async () => {
    const { list, toasts, onGoHome } = setup({}, { activeConversationId: CONVERSATION_A.id });

    fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Alpha plans" }), {
      detail: 1,
    });

    await waitFor(() => {
      expect(toasts.show).toHaveBeenCalledTimes(1);
    });
    expect(list.archive).toHaveBeenCalledWith(CONVERSATION_A.id);
    expect(onGoHome).toHaveBeenCalledTimes(1);
  });

  describe("focus after a mouse archive", () => {
    it("moves to the next row, else the previous one", async () => {
      setup();

      fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Beta notes" }), {
        detail: 1,
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("link", { name: /Gamma ideas/ }));
      });

      fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Gamma ideas" }), {
        detail: 1,
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("link", { name: /Beta notes/ }));
      });
    });

    it("falls back to New conversation when the row has no neighbour", async () => {
      setup({ items: [CONVERSATION_A] });

      fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Alpha plans" }), {
        detail: 1,
      });

      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("link", { name: "New conversation" }));
      });
    });
  });

  it("keeps rows independent: only the row with a pending request is busy", async () => {
    let finish: () => void = () => undefined;
    setup({
      archive: vi.fn(
        () =>
          new Promise<ActionResult>((resolve) => {
            finish = () => {
              resolve({ ok: true });
            };
          }),
      ),
    });

    fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Alpha plans" }), {
      detail: 1,
    });

    await waitFor(() => {
      const busy = screen.getAllByRole("listitem").map((row) => row.getAttribute("aria-busy"));
      expect(busy).toEqual(["true", "false", "false"]);
    });
    const otherRowButtons = within(screen.getAllByRole("listitem")[1] as HTMLElement).getAllByRole(
      "button",
    );
    expect(otherRowButtons.every((button) => !(button as HTMLButtonElement).disabled)).toBe(true);
    finish();
  });
});
