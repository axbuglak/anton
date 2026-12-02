import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithRouter } from "../testing/render-with-router.js";
import { NewConversationButton } from "./NewConversationButton.js";

afterEach(cleanup);

const OPEN_CONVERSATION_PATH = "/c/conv_AAAAAAAAAAAA";

describe("NewConversationButton", () => {
  it("is a link to home labelled New conversation", () => {
    renderWithRouter(<NewConversationButton onSelect={vi.fn()} />);

    const link = screen.getByRole("link", { name: "New conversation" });
    expect(link.getAttribute("href")).toBe("/");
  });

  it("navigates home and calls onSelect from a conversation", () => {
    const onSelect = vi.fn();
    const { store } = renderWithRouter(<NewConversationButton onSelect={onSelect} />, {
      path: OPEN_CONVERSATION_PATH,
    });

    fireEvent.click(screen.getByRole("link", { name: "New conversation" }));

    expect(store.getSnapshot().route).toEqual({ kind: "home" });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("calls onSelect when the app is already at home", () => {
    const onSelect = vi.fn();
    const { store } = renderWithRouter(<NewConversationButton onSelect={onSelect} />, {
      path: "/",
    });
    const lengthBefore = window.history.length;

    fireEvent.click(screen.getByRole("link", { name: "New conversation" }));

    expect(window.history.length).toBe(lengthBefore);
    expect(store.getSnapshot().route).toEqual({ kind: "home" });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("leaves a modified click to the browser", () => {
    const onSelect = vi.fn();
    renderWithRouter(<NewConversationButton onSelect={onSelect} />, {
      path: OPEN_CONVERSATION_PATH,
    });

    const link = screen.getByRole("link", { name: "New conversation" });
    // jsdom cannot navigate: keep it from logging a "not implemented" error for the browser's job.
    link.addEventListener("click", (event) => {
      event.preventDefault();
    });
    fireEvent.click(link, { ctrlKey: true });

    expect(onSelect).not.toHaveBeenCalled();
  });
});
