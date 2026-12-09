import type { ApiClient } from "@anton/api-client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app/App.js";
import { createFakeBackend } from "../testing/fake-backend.js";
import { memoryDto, statusDto } from "./memory-fixtures.js";

// The real App (router, shell, sidebar, chat) over a fake server: the knowledge area as a route.

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  expect(consoleError).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

function showApp(path: string, overrides: Partial<ApiClient> = {}) {
  const backend = createFakeBackend([
    { id: "conv_ALPHA1", title: "Alpha plans", messages: ["Q", "A"] },
  ]);
  const client: ApiClient = {
    ...backend.client,
    getMemoryStatus: () => Promise.resolve(statusDto()),
    listMemoryRecords: () => Promise.resolve({ items: [memoryDto()], nextCursor: null }),
    searchMemory: () => Promise.resolve({ hits: [] }),
    ...overrides,
  };
  window.history.replaceState(null, "", path);
  return render(<App createClient={() => client} />);
}

describe("knowledge area routing", () => {
  it("opens the area from a deep link, with the three panels and a focused heading", async () => {
    showApp("/memory");

    const heading = await screen.findByRole("heading", { name: "Knowledge and memory", level: 2 });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByRole("heading", { name: "Search" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Memories" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Index status" })).toBeTruthy();
    expect(await screen.findByText("Anton likes tea")).toBeTruthy();
    expect(await screen.findByText("12")).toBeTruthy();
  });

  it("navigates from the header link, marks it current, and back and forward work", async () => {
    showApp("/c/conv_ALPHA1");
    await screen.findByRole("log", { name: "Conversation" });

    const link = screen.getByRole("link", { name: "Knowledge" });
    fireEvent.click(link);
    await screen.findByRole("heading", { name: "Knowledge and memory" });
    expect(window.location.pathname).toBe("/memory");
    expect(screen.getByRole("link", { name: "Knowledge" }).getAttribute("aria-current")).toBe(
      "page",
    );

    act(() => {
      window.history.back();
    });
    await screen.findByRole("log", { name: "Conversation" });
    expect(window.location.pathname).toBe("/c/conv_ALPHA1");

    act(() => {
      window.history.forward();
    });
    await screen.findByRole("heading", { name: "Knowledge and memory" });
  });

  it("goes back to a conversation from the sidebar and keeps its link working", async () => {
    showApp("/memory");
    await screen.findByRole("heading", { name: "Knowledge and memory" });

    const nav = screen.getByRole("navigation", { name: "Conversations" });
    fireEvent.click(await within(nav).findByRole("link", { name: /Alpha plans/ }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/c/conv_ALPHA1");
    });
    await screen.findByRole("log", { name: "Conversation" });
  });
});
