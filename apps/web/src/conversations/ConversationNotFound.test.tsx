import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderWithRouter } from "../testing/render-with-router.js";
import { ConversationNotFound } from "./ConversationNotFound.js";

afterEach(cleanup);

describe("ConversationNotFound", () => {
  it("says so with a fixed text and a heading", () => {
    renderWithRouter(<ConversationNotFound />, { path: "/c/conv_ABC123def456" });

    expect(
      screen.getByRole("heading", { level: 2, name: "This conversation no longer exists" }),
    ).toBeDefined();
  });

  it("moves the focus to the heading, so the replaced content is announced", () => {
    renderWithRouter(<ConversationNotFound />);

    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });

  it("links back to the start and navigates there in-app", () => {
    const { store } = renderWithRouter(<ConversationNotFound />, { path: "/c/conv_ABC123def456" });
    const link = screen.getByRole("link", { name: "Back to the start" });
    expect(link.getAttribute("href")).toBe("/");

    fireEvent.click(link, { button: 0 });

    expect(store.getSnapshot().route).toEqual({ kind: "home" });
    expect(window.location.pathname).toBe("/");
  });
});
