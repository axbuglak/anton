import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { conversationDto } from "../testing/chat-fixtures.js";
import { RouterProvider } from "../routing/RouterProvider.js";
import { renderWithRouter } from "../testing/render-with-router.js";
import { assertSafeDom, UI_DOM_POLICY } from "../testing/assert-safe-dom.js";
import type { ActionResult } from "./list-types.js";
import { ConversationItem, type ConversationItemProps } from "./ConversationItem.js";
import { CONVERSATION_A, fakeList, fakeToasts } from "./fake-list.js";

afterEach(cleanup);

function setup(overrides: Partial<ConversationItemProps> = {}) {
  const list = fakeList();
  const toasts = fakeToasts();
  const props: ConversationItemProps = {
    conversation: CONVERSATION_A,
    isActive: false,
    actions: list,
    toasts: toasts.controller,
    onGoHome: vi.fn(),
    onSelect: vi.fn(),
    getFallbackFocus: () => null,
    ...overrides,
  };
  const view = renderWithRouter(
    <ul>
      <ConversationItem {...props} />
    </ul>,
  );
  return { props, list, toasts, ...view };
}

/** A stand-in for the rendered toast: the same data attributes the toast component sets. */
function fakeVisibleToast(id: number, withAction: boolean): HTMLButtonElement {
  const toast = document.createElement("div");
  toast.setAttribute("data-toast-id", String(id));
  const action = document.createElement("button");
  action.setAttribute("data-toast-id", String(id));
  if (withAction) action.setAttribute("data-toast-action", "");
  toast.append(action);
  document.body.append(toast);
  return action;
}

const rowLink = () => screen.getByRole("link", { name: /Alpha plans/ });
const renameInput = () => screen.getByRole("textbox", { name: "Conversation title" });

describe("ConversationItem", () => {
  it("links to the conversation and shows its title with a full-title tooltip", () => {
    setup();

    const link = rowLink();
    expect(link.getAttribute("href")).toBe(`/c/${CONVERSATION_A.id}`);
    expect(link.getAttribute("title")).toBe("Alpha plans");
    expect(link.getAttribute("aria-current")).toBeNull();
  });

  it("marks the active conversation with aria-current", () => {
    setup({ isActive: true });

    expect(rowLink().getAttribute("aria-current")).toBe("page");
  });

  it("calls onSelect after navigating", () => {
    const { props } = setup();

    fireEvent.click(rowLink());

    expect(props.onSelect).toHaveBeenCalledTimes(1);
  });

  it("renders a hostile title as literal text", () => {
    const hostile = "<img src=x onerror=alert(1)> **bold** [x](javascript:alert(1))";
    const { container } = setup({
      conversation: conversationDto({ id: "conv_XXXXXXXXXXXX", title: hostile }),
    });

    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(hostile)).toBeDefined();
    // The row's own links and buttons are outside the policy (relative href, button): check the text node's box.
    const titleBox = container.querySelector(".conversation-item__title");
    expect(titleBox).not.toBeNull();
    assertSafeDom(titleBox as Element, UI_DOM_POLICY);
    // Only the <bdi> isolation wrapper, which holds the text itself.
    expect(Array.from(titleBox?.children ?? []).map((child) => child.tagName)).toEqual(["BDI"]);
    expect(titleBox?.querySelector("bdi")?.children).toHaveLength(0);
    expect(container.querySelector("[onerror]")).toBeNull();
  });

  it("falls back to a placeholder for a blank title", () => {
    setup({ conversation: conversationDto({ id: "conv_XXXXXXXXXXXX", title: "  " }) });

    expect(screen.getByText("Untitled conversation")).toBeDefined();
  });

  it("isolates the title text so a bidi override cannot reorder the row", () => {
    setup({ conversation: conversationDto({ ...CONVERSATION_A, title: "\u202Eevil" }) });

    const bdi = document.querySelector(".conversation-item__title bdi");
    expect(bdi?.textContent).toBe("\u202Eevil");
  });

  it.each([
    ["zero-width characters", "\u200B\u200C\u200D"],
    ["bidi controls", "\u202E\u202C\u2066\u2069"],
    ["Hangul filler", "\u3164"],
    ["blank Braille", "\u2800"],
    ["mixed with spaces", " \u200B \u2800\uFEFF "],
  ])("shows the placeholder, in the label too, for a title of only %s", (_name, title) => {
    setup({ conversation: conversationDto({ id: "conv_XXXXXXXXXXXX", title }) });

    expect(screen.getByText("Untitled conversation")).toBeDefined();
    expect(screen.getByRole("link").getAttribute("title")).toBe("Untitled conversation");
    expect(
      screen.getByRole("button", { name: "Archive conversation: Untitled conversation" }),
    ).toBeDefined();
  });

  it("keeps a title that has visible characters between invisible ones", () => {
    setup({ conversation: conversationDto({ id: "conv_XXXXXXXXXXXX", title: "\u200BHi\u200B" }) });

    expect(screen.queryByText("Untitled conversation")).toBeNull();
    expect(screen.getByRole("link").getAttribute("title")).toBe("\u200BHi\u200B");
  });

  it("shows a text activity marker while a run is active", () => {
    setup({
      conversation: conversationDto({ ...CONVERSATION_A, activeRunId: "run_AAAAAAAAAAAA" }),
    });

    expect(screen.getByText("Answering…")).toBeDefined();
  });

  it("shows no activity marker without a run", () => {
    setup();

    expect(screen.queryByText("Answering…")).toBeNull();
  });

  it("labels the action buttons with the title", () => {
    setup();

    expect(screen.getByRole("button", { name: "Rename conversation: Alpha plans" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Archive conversation: Alpha plans" })).toBeDefined();
  });

  it("adds no live region of its own", () => {
    const { container } = setup();

    expect(container.querySelector('[role="status"], [role="alert"], [aria-live]')).toBeNull();
  });

  describe("rename", () => {
    it("starts with the Rename button and commits with Enter", async () => {
      const { list } = setup();

      fireEvent.click(screen.getByRole("button", { name: /Rename conversation/ }));
      fireEvent.change(renameInput(), { target: { value: "Renamed" } });
      fireEvent.keyDown(renameInput(), { key: "Enter" });

      expect(list.rename).toHaveBeenCalledExactlyOnceWith(CONVERSATION_A.id, "Renamed");
      await waitFor(() => {
        expect(document.activeElement).toBe(rowLink());
      });
    });

    it("starts with F2 on the focused row link", () => {
      setup();

      fireEvent.keyDown(rowLink(), { key: "F2" });

      expect(renameInput()).toBeDefined();
    });

    it("ignores F2 from other elements of the row", () => {
      setup();

      fireEvent.keyDown(screen.getByRole("button", { name: /Archive conversation/ }), {
        key: "F2",
      });

      expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("cancels with Escape, returns focus to the link and does not rename", async () => {
      const { list } = setup();

      fireEvent.keyDown(rowLink(), { key: "F2" });
      fireEvent.change(renameInput(), { target: { value: "Nope" } });
      fireEvent.keyDown(renameInput(), { key: "Escape" });

      expect(list.rename).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(document.activeElement).toBe(rowLink());
      });
    });

    it.each([
      ["empty", ""],
      ["unchanged", "Alpha plans"],
    ])("treats an %s title as a silent cancel", (_name, value) => {
      const { list, toasts } = setup();

      fireEvent.keyDown(rowLink(), { key: "F2" });
      fireEvent.change(renameInput(), { target: { value } });
      fireEvent.keyDown(renameInput(), { key: "Enter" });

      expect(list.rename).not.toHaveBeenCalled();
      expect(toasts.show).not.toHaveBeenCalled();
      expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("commits a changed title on blur without stealing focus", () => {
      const { list } = setup();

      fireEvent.keyDown(rowLink(), { key: "F2" });
      fireEvent.change(renameInput(), { target: { value: "Blurred" } });
      fireEvent.blur(renameInput());

      expect(list.rename).toHaveBeenCalledExactlyOnceWith(CONVERSATION_A.id, "Blurred");
      expect(document.activeElement).not.toBe(rowLink());
    });

    it("ignores Enter while an input method is composing", () => {
      const { list } = setup();

      fireEvent.keyDown(rowLink(), { key: "F2" });
      fireEvent.change(renameInput(), { target: { value: "日本語" } });
      fireEvent.keyDown(renameInput(), { key: "Enter", isComposing: true });

      expect(list.rename).not.toHaveBeenCalled();
      expect(renameInput()).toBeDefined();
    });

    it("shows the fixed failure text as an error toast", async () => {
      const failing = fakeList({
        rename: vi.fn(() =>
          Promise.resolve({ ok: false as const, message: "Could not rename the conversation." }),
        ),
      });
      const { toasts } = setup({ actions: failing });

      fireEvent.keyDown(rowLink(), { key: "F2" });
      fireEvent.change(renameInput(), { target: { value: "Renamed" } });
      fireEvent.keyDown(renameInput(), { key: "Enter" });

      await waitFor(() => {
        expect(toasts.show).toHaveBeenCalledExactlyOnceWith({
          kind: "error",
          message: "Could not rename the conversation.",
        });
      });
    });
  });

  describe("archive", () => {
    const archiveButton = () => screen.getByRole("button", { name: /Archive conversation/ });

    it("archives and offers Undo that restores", async () => {
      const { list, toasts, props } = setup();

      fireEvent.click(archiveButton(), { detail: 1 });

      await waitFor(() => {
        expect(toasts.show).toHaveBeenCalledTimes(1);
      });
      expect(list.archive).toHaveBeenCalledExactlyOnceWith(CONVERSATION_A.id);
      expect(props.onGoHome).not.toHaveBeenCalled();
      const request = toasts.show.mock.calls[0]?.[0];
      expect(request).toMatchObject({ kind: "info", message: "Conversation archived" });
      expect(request?.action?.label).toBe("Undo");

      request?.action?.run();

      expect(list.restore).toHaveBeenCalledExactlyOnceWith(CONVERSATION_A.id);
    });

    it("goes home when the open conversation is archived", async () => {
      const { props } = setup({ isActive: true });

      fireEvent.click(archiveButton(), { detail: 1 });

      await waitFor(() => {
        expect(props.onGoHome).toHaveBeenCalledTimes(1);
      });
    });

    it("shows an error toast when archiving fails and stays where it is", async () => {
      const failing = fakeList({
        archive: vi.fn(() => Promise.resolve({ ok: false as const, message: "x" })),
      });
      const { toasts, props } = setup({ actions: failing, isActive: true });

      fireEvent.click(archiveButton(), { detail: 1 });

      await waitFor(() => {
        expect(toasts.show).toHaveBeenCalledExactlyOnceWith({
          kind: "error",
          message: "Could not archive the conversation.",
        });
      });
      expect(props.onGoHome).not.toHaveBeenCalled();
    });

    it("shows an error toast when Undo fails", async () => {
      const failing = fakeList({
        restore: vi.fn(() => Promise.resolve({ ok: false as const, message: "x" })),
      });
      const { toasts } = setup({ actions: failing });

      fireEvent.click(archiveButton(), { detail: 1 });
      await waitFor(() => {
        expect(toasts.show).toHaveBeenCalledTimes(1);
      });
      toasts.show.mock.calls[0]?.[0].action?.run();

      await waitFor(() => {
        expect(toasts.show).toHaveBeenLastCalledWith({
          kind: "error",
          message: "Could not restore the conversation.",
        });
      });
    });

    it("focuses the toast action after a keyboard click", async () => {
      const { toasts } = setup();
      const undo = fakeVisibleToast(7, true);
      toasts.show.mockImplementation(() => 7);

      fireEvent.click(archiveButton(), { detail: 0 });

      await waitFor(() => {
        expect(document.activeElement).toBe(undo);
      });
      undo.parentElement?.remove();
    });

    it("focuses the neighbour, not an earlier toast's Undo, when its own toast is queued", async () => {
      const next = document.createElement("li");
      const nextLink = document.createElement("a");
      nextLink.href = "/next";
      next.append(nextLink);
      const { toasts, container } = setup();
      container.querySelector("ul")?.append(next);
      // Toast 3 is visible with its Undo; ours (4) waits behind it.
      const earlierUndo = fakeVisibleToast(3, true);
      toasts.show.mockImplementation(() => 4);

      fireEvent.click(archiveButton(), { detail: 0 });

      // Well under the 30 frames the wait would take without the immediate fallback.
      await waitFor(
        () => {
          expect(document.activeElement).toBe(nextLink);
        },
        { timeout: 150 },
      );
      expect(document.activeElement).not.toBe(earlierUndo);
      earlierUndo.parentElement?.remove();
    });

    it("does not steal focus when a queued toast later becomes visible", async () => {
      const next = document.createElement("li");
      const nextLink = document.createElement("a");
      nextLink.href = "/next";
      next.append(nextLink);
      const { toasts, container } = setup();
      container.querySelector("ul")?.append(next);
      const earlier = fakeVisibleToast(3, true);
      toasts.show.mockImplementation(() => 4);
      fireEvent.click(archiveButton(), { detail: 0 });
      await waitFor(() => {
        expect(document.activeElement).toBe(nextLink);
      });

      earlier.parentElement?.remove();
      const later = fakeVisibleToast(4, true);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => requestAnimationFrame(resolve));

      expect(document.activeElement).toBe(nextLink);
      later.parentElement?.remove();
    });

    it("focuses the neighbour at once when the toast was dropped (null id)", async () => {
      const next = document.createElement("li");
      const nextLink = document.createElement("a");
      nextLink.href = "/next";
      next.append(nextLink);
      const { toasts, container } = setup();
      container.querySelector("ul")?.append(next);
      toasts.show.mockImplementation(() => null);

      fireEvent.click(archiveButton(), { detail: 0 });

      await waitFor(() => {
        expect(document.activeElement).toBe(nextLink);
      });
    });

    it("asks the toast to restore focus to the neighbour row, else the fallback", async () => {
      const next = document.createElement("li");
      const nextLink = document.createElement("a");
      nextLink.href = "/next";
      next.append(nextLink);
      const fallback = document.createElement("button");
      document.body.append(fallback);
      const { toasts, container } = setup({ getFallbackFocus: () => fallback });
      container.querySelector("ul")?.append(next);

      fireEvent.click(archiveButton(), { detail: 1 });
      await waitFor(() => {
        expect(toasts.show).toHaveBeenCalledTimes(1);
      });
      const restoreFocusTo = toasts.show.mock.calls[0]?.[0].restoreFocusTo;

      expect(restoreFocusTo?.()).toBe(nextLink);
      next.remove();
      expect(restoreFocusTo?.()).toBe(fallback);
      fallback.remove();
    });

    describe("going home depends on the route when the request settles", () => {
      function pendingArchive() {
        let finish: (result: ActionResult) => void = () => undefined;
        const list = fakeList({
          archive: vi.fn(
            () =>
              new Promise<ActionResult>((resolve) => {
                finish = resolve;
              }),
          ),
        });
        return {
          list,
          finish: (result: ActionResult) => {
            finish(result);
          },
        };
      }

      it("does not go home when the person switched away before the request returned", async () => {
        const { list, finish } = pendingArchive();
        const { props, rerender, store } = setup({ actions: list, isActive: true });
        fireEvent.click(archiveButton(), { detail: 1 });
        await waitFor(() => {
          expect(list.archive).toHaveBeenCalledTimes(1);
        });

        rerender(
          <RouterProvider store={store}>
            <ul>
              <ConversationItem {...props} actions={list} isActive={false} />
            </ul>
          </RouterProvider>,
        );
        finish({ ok: true });

        await waitFor(() => {
          expect(props.toasts.show).toHaveBeenCalledTimes(1);
        });
        expect(props.onGoHome).not.toHaveBeenCalled();
      });

      it("goes home when the person opened the row before the request returned", async () => {
        const { list, finish } = pendingArchive();
        const { props, rerender, store } = setup({ actions: list, isActive: false });
        fireEvent.click(archiveButton(), { detail: 1 });
        await waitFor(() => {
          expect(list.archive).toHaveBeenCalledTimes(1);
        });

        rerender(
          <RouterProvider store={store}>
            <ul>
              <ConversationItem {...props} actions={list} isActive />
            </ul>
          </RouterProvider>,
        );
        finish({ ok: true });

        await waitFor(() => {
          expect(props.onGoHome).toHaveBeenCalledTimes(1);
        });
      });
    });

    it("focuses the next row after a mouse click", async () => {
      const next = document.createElement("li");
      const nextLink = document.createElement("a");
      nextLink.href = "/next";
      next.append(nextLink);
      const { container } = setup();
      container.querySelector("ul")?.append(next);

      fireEvent.click(archiveButton(), { detail: 1 });

      await waitFor(() => {
        expect(document.activeElement).toBe(nextLink);
      });
    });

    it("disables the buttons and marks the row busy while a request is pending", async () => {
      let finish: (result: ActionResult) => void = () => undefined;
      const pending = fakeList({
        archive: vi.fn(
          () =>
            new Promise<ActionResult>((resolve) => {
              finish = resolve;
            }),
        ),
      });
      setup({ actions: pending });

      fireEvent.click(archiveButton(), { detail: 1 });

      await waitFor(() => {
        expect(screen.getByRole("listitem").getAttribute("aria-busy")).toBe("true");
      });
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /Archive/ }).disabled).toBe(
        true,
      );
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /Rename/ }).disabled).toBe(true);
      fireEvent.click(archiveButton(), { detail: 1 });
      expect(pending.archive).toHaveBeenCalledTimes(1);

      finish({ ok: true });
      await waitFor(() => {
        expect(screen.getByRole("listitem").getAttribute("aria-busy")).toBe("false");
      });
    });
  });
});
