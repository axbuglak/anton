import { ApiError } from "@anton/api-client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assistantMessage,
  delta,
  resetEventSeq,
  runCompleted,
  runStarted,
  TEST_RUN_ID,
} from "../testing/events.js";
import { createFakeBackend, type FakeBackend } from "../testing/fake-backend.js";
import { App } from "./App.js";

// The real App (router, list, toasts, shell, chat, useRun) over an in-memory fake server.
// Only the ApiClient is scripted. Everything is awaited with findBy/waitFor: no wall-clock sleeps.

const ALPHA = "conv_ALPHA1";
const BETA = "conv_BETA1";
const GAMMA = "conv_GAMMA1";
const NEW_ID = "conv_NEW1";

// Oldest first: the fake server stamps them in order, so Gamma is the newest.
const SEED = [
  { id: ALPHA, title: "Alpha plans", messages: ["Alpha question", "Alpha answer"] },
  { id: BETA, title: "Beta notes", messages: ["Beta question", "Beta answer"] },
  { id: GAMMA, title: "Gamma ideas", messages: ["Gamma question", "Gamma answer"] },
] as const;

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetEventSeq();
  window.history.replaceState(null, "", "/");
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // Any React act() or key warning reaches the console: none may occur in these flows.
  expect(consoleError).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

function showApp(backend: FakeBackend, path = "/") {
  window.history.replaceState(null, "", path);
  return render(<App createClient={() => backend.client} />);
}

const titles = (): string[] =>
  within(screen.getByRole("navigation", { name: "Conversations" }))
    .getAllByRole("link")
    .slice(1)
    .map((link) => link.textContent.replace("Answering…", ""));

const composer = (): HTMLTextAreaElement =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });

const politeRegion = (): string => document.querySelector("[data-toast-live]")?.textContent ?? "";

function open(title: string): void {
  fireEvent.click(screen.getByRole("link", { name: title }), { button: 0 });
}

async function send(text: string): Promise<void> {
  fireEvent.change(composer(), { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(composer(), { key: "Enter" });
    await Promise.resolve();
  });
}

async function push(backend: FakeBackend, ...events: Parameters<FakeBackend["run"]["push"]>[0][]) {
  await act(async () => {
    for (const event of events) backend.run.push(event);
    await Promise.resolve();
  });
}

function stubNarrowViewport(): void {
  const query = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => query);
}

const toggle = (): HTMLElement => screen.getByRole("button", { name: "Conversations" });

describe("App: the conversation list", () => {
  it("loads the list on mount, newest first, and marks the open conversation", async () => {
    const backend = createFakeBackend(SEED);

    showApp(backend, `/c/${BETA}`);

    await screen.findByRole("link", { name: "Gamma ideas" });
    expect(titles()).toEqual(["Gamma ideas", "Beta notes", "Alpha plans"]);
    expect(screen.getByRole("link", { name: "Beta notes" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(backend.spies.listConversations).toHaveBeenCalledTimes(1);
  });

  it("keeps one status region, one navigation landmark and the skip link first", async () => {
    const backend = createFakeBackend(SEED);

    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    const firstFocusable = document.querySelector("a[href], button, input, textarea");
    expect(firstFocusable?.textContent).toBe("Skip to content");
  });

  it("shows the error state with a retry that recovers", async () => {
    const backend = createFakeBackend(SEED);
    backend.failNext("listConversations");

    showApp(backend);
    await screen.findByText("Could not load conversations.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await screen.findByRole("link", { name: "Gamma ideas" });
  });
});

describe("App: the first message at home", () => {
  it("adds the conversation with its title, replaces the URL and keeps streaming", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });
    const historyLength = window.history.length;

    await send("Plan my week");
    await push(
      backend,
      runStarted({ conversationId: NEW_ID }),
      delta("Mon", { conversationId: NEW_ID }),
    );

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${NEW_ID}`);
    });
    expect(window.history.length).toBe(historyLength);
    await screen.findByRole("link", { name: /^Plan my week/ });
    expect(titles()[0]).toBe("Plan my week");

    await push(backend, delta("day", { conversationId: NEW_ID }));
    await waitFor(() => {
      expect(screen.getByRole("log").textContent).toContain("Monday");
    });
    expect(backend.run.isAborted).toBe(false);
    expect(backend.run.calls).toEqual([{ runId: TEST_RUN_ID, afterSeq: 0 }]);
    expect(screen.getByRole("link", { name: /^Plan my week/ }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("refreshes the list once for the creation and once for the accepted message at most", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    await send("Plan my week");
    await screen.findByRole("link", { name: /^Plan my week/ });

    // The initial load plus two refreshes at most (creation, accepted); coalescing may merge them.
    expect(backend.spies.listConversations.mock.calls.length).toBeLessThanOrEqual(3);
    expect(backend.spies.listConversations.mock.calls.length).toBeGreaterThan(1);
  });

  it("refreshes the list when the run ends", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend, `/c/${ALPHA}`);
    await screen.findByText("Alpha answer");

    await send("Again");
    await push(
      backend,
      runStarted({ conversationId: ALPHA }),
      assistantMessage("Sure", { conversationId: ALPHA }),
      runCompleted({ conversationId: ALPHA }),
    );

    // The new activity moves Alpha to the top.
    await waitFor(() => {
      expect(titles()[0]).toBe("Alpha plans");
    });
  });
});

describe("App: switching conversations", () => {
  it("opens a conversation from the sidebar: URL, messages and focus in the composer", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    open("Beta notes");

    await screen.findByText("Beta answer");
    expect(window.location.pathname).toBe(`/c/${BETA}`);
    expect(document.activeElement).toBe(composer());
  });

  it("closes the drawer on a narrow layout and still lands the focus in the composer", async () => {
    stubNarrowViewport();
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");

    open("Beta notes");

    await screen.findByText("Beta answer");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(composer());
    // The list state lives above the drawer: closing it did not reload anything.
    expect(backend.spies.listConversations).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(["Gamma ideas", "Beta notes", "Alpha plans"]);
  });

  it("starts a new conversation: home, empty chat and the composer focused", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend, `/c/${BETA}`);
    await screen.findByText("Beta answer");

    fireEvent.click(screen.getByRole("link", { name: "New conversation" }), { button: 0 });

    await screen.findByText("Start the conversation");
    expect(window.location.pathname).toBe("/");
    expect(document.activeElement).toBe(composer());
  });

  it("moves the focus to the composer when New conversation is clicked at home", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByText("Start the conversation");
    const link = screen.getByRole("link", { name: "New conversation" });
    link.focus();
    expect(document.activeElement).toBe(link);

    fireEvent.click(link, { button: 0 });

    expect(document.activeElement).toBe(composer());
    expect(window.location.pathname).toBe("/");
  });

  it("switches conversations on back and forward", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend, `/c/${ALPHA}`);
    await screen.findByText("Alpha answer");
    open("Beta notes");
    await screen.findByText("Beta answer");

    act(() => {
      window.history.back();
    });
    await screen.findByText("Alpha answer");
    expect(window.location.pathname).toBe(`/c/${ALPHA}`);
    expect(screen.getByRole("link", { name: "Alpha plans" }).getAttribute("aria-current")).toBe(
      "page",
    );

    act(() => {
      window.history.forward();
    });
    await screen.findByText("Beta answer");
    expect(window.location.pathname).toBe(`/c/${BETA}`);
  });
});

describe("App: rename", () => {
  it("renames inline with the keyboard and keeps the order", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });
    const link = screen.getByRole("link", { name: "Alpha plans" });
    link.focus();

    fireEvent.keyDown(link, { key: "F2" });
    const input = screen.getByRole("textbox", { name: "Conversation title" });
    fireEvent.change(input, { target: { value: "Alpha renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await screen.findByRole("link", { name: "Alpha renamed" });
    await waitFor(() => {
      expect(backend.serverTitle(ALPHA)).toBe("Alpha renamed");
    });
    expect(titles()).toEqual(["Gamma ideas", "Beta notes", "Alpha renamed"]);
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Alpha renamed" }));
  });

  it("puts the old title back and shows a fixed error text when the rename fails", async () => {
    const backend = createFakeBackend(SEED);
    backend.failNext("updateConversation");
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    fireEvent.click(screen.getByRole("button", { name: "Rename conversation: Alpha plans" }));
    const input = screen.getByRole("textbox", { name: "Conversation title" });
    fireEvent.change(input, { target: { value: "Broken" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(politeRegion()).toBe("Error: Something went wrong on the server.");
    });
    expect(titles()).toEqual(["Gamma ideas", "Beta notes", "Alpha plans"]);
  });
});

describe("App: archive and undo", () => {
  it("archives a row, announces the toast and restores it with Undo", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Beta notes" }));

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Beta notes" })).toBeNull();
    });
    expect(politeRegion()).toBe("Conversation archived. Undo available");
    const undo = await screen.findByRole("button", { name: "Undo" });
    // Outside the shell, so it stays visible when the drawer closes.
    expect(undo.closest(".shell__sidebar")).toBeNull();

    fireEvent.click(undo);

    await screen.findByRole("link", { name: "Beta notes" });
    expect(titles()).toEqual(["Gamma ideas", "Beta notes", "Alpha plans"]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("goes home when the open conversation is archived", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend, `/c/${BETA}`);
    await screen.findByText("Beta answer");

    fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Beta notes" }));

    await screen.findByText("Start the conversation");
    expect(window.location.pathname).toBe("/");
    expect(screen.queryByRole("link", { name: "Beta notes" })).toBeNull();
  });

  it("shows a fixed error toast and keeps the row when archiving fails", async () => {
    const backend = createFakeBackend(SEED);
    backend.failNext("updateConversation");
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Beta notes" }));

    await waitFor(() => {
      expect(politeRegion()).toBe("Error: Could not archive the conversation.");
    });
    expect(screen.getByRole("link", { name: "Beta notes" })).toBeDefined();
  });

  it("shows a fixed error toast when Undo fails", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });
    fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Beta notes" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    backend.failNext(
      "updateConversation",
      new ApiError({ code: "internal_error", status: 500, requestId: "req_x" }),
    );

    fireEvent.click(undo);

    await waitFor(() => {
      expect(politeRegion()).toBe("Error: Could not restore the conversation.");
    });
    expect(screen.queryByRole("link", { name: "Beta notes" })).toBeNull();
  });
});

describe("App: reload and deep links", () => {
  it("restores the list and the messages after a reload", async () => {
    const backend = createFakeBackend(SEED);
    const first = showApp(backend, `/c/${ALPHA}`);
    await screen.findByText("Alpha answer");
    first.unmount();

    showApp(backend, `/c/${ALPHA}`);

    await screen.findByText("Alpha answer");
    await screen.findByRole("link", { name: "Gamma ideas" });
    expect(titles()).toEqual(["Gamma ideas", "Beta notes", "Alpha plans"]);
  });

  it("reattaches to an active run from seq 0 after a reload", async () => {
    const backend = createFakeBackend([
      { id: ALPHA, title: "Alpha plans", messages: ["Alpha question"], activeRunId: TEST_RUN_ID },
    ]);
    const first = showApp(backend, `/c/${ALPHA}`);
    await screen.findByRole("button", { name: "Stop" });
    first.unmount();

    showApp(backend, `/c/${ALPHA}`);
    await screen.findByRole("button", { name: "Stop" });

    expect(backend.run.calls).toEqual([
      { runId: TEST_RUN_ID, afterSeq: 0 },
      { runId: TEST_RUN_ID, afterSeq: 0 },
    ]);
    await push(
      backend,
      runStarted({ conversationId: ALPHA }),
      delta("Back again", { conversationId: ALPHA }),
    );
    await waitFor(() => {
      expect(screen.getByRole("log").textContent).toContain("Back again");
    });
  });

  it("shows not-found with a link home for an unknown conversation", async () => {
    const backend = createFakeBackend(SEED);

    showApp(backend, "/c/conv_GONE9");

    await screen.findByRole("heading", { name: "This conversation no longer exists" });
    await screen.findByRole("link", { name: "Gamma ideas" });
    fireEvent.click(screen.getByRole("link", { name: "Back to the start" }), { button: 0 });
    await screen.findByText("Start the conversation");
    expect(window.location.pathname).toBe("/");
  });
});

describe("App: a fragment navigation keeps the draft", () => {
  it("does not remount the composer when the skip link fires popstate", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend, `/c/${ALPHA}`);
    await screen.findByText("Alpha answer");
    fireEvent.change(composer(), { target: { value: "half-typed" } });
    const element = composer();

    // The browser fires popstate for a same-document fragment navigation: the route is unchanged.
    // jsdom does not implement that navigation, so the click is prevented and popstate is sent.
    const preventNavigation = (event: Event): void => {
      event.preventDefault();
    };
    document.addEventListener("click", preventNavigation);
    fireEvent.click(screen.getByRole("link", { name: "Skip to content" }), { button: 0 });
    document.removeEventListener("click", preventNavigation);
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(composer()).toBe(element);
    expect(composer().value).toBe("half-typed");
  });
});

describe("App: paging", () => {
  const MANY = Array.from({ length: 35 }, (_, index) => ({
    id: `conv_P${String(index).padStart(3, "0")}`,
    title: `Chat ${String(index)}`,
  }));

  it("loads the next page with Load more and then ends the list", async () => {
    const backend = createFakeBackend(MANY);
    showApp(backend);
    await screen.findByRole("link", { name: "Chat 34" });
    expect(titles()).toHaveLength(30);

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));

    await screen.findByRole("link", { name: "Chat 0" });
    expect(titles()).toHaveLength(35);
    expect(titles().at(-1)).toBe("Chat 0");
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("puts the last loaded row back with Undo although more pages exist", async () => {
    const backend = createFakeBackend(MANY);
    showApp(backend);
    await screen.findByRole("link", { name: "Chat 34" });
    expect(titles().at(-1)).toBe("Chat 5");

    fireEvent.click(screen.getByRole("button", { name: "Archive conversation: Chat 5" }));
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Chat 5" })).toBeNull();
    });
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));

    await waitFor(() => {
      expect(titles().at(-1)).toBe("Chat 5");
    });
    expect(titles()).toHaveLength(30);
    // The refresh that follows the restore does not duplicate it, and Load more still works.
    await waitFor(() => {
      expect(backend.spies.listConversations.mock.calls.length).toBeGreaterThan(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole("link", { name: "Chat 0" });
    expect(titles()).toHaveLength(35);
    expect(new Set(titles()).size).toBe(35);
  });
});

describe("App: toast focus and tab order", () => {
  const archive = (title: string): void => {
    fireEvent.click(screen.getByRole("button", { name: `Archive conversation: ${title}` }), {
      detail: 0,
    });
  };

  it("keeps the skip link the first focusable element while a toast is visible", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    archive("Beta notes");
    await screen.findByRole("button", { name: "Undo" });

    const focusables = Array.from(
      document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), textarea, input"),
    );
    expect(focusables[0]?.textContent).toBe("Skip to content");
    const toast = document.querySelector(".toast");
    const shell = document.querySelector(".shell");
    expect(toast?.compareDocumentPosition(shell as Node)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
  });

  it("focuses the Undo of its own toast after a keyboard archive", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });

    archive("Beta notes");

    const undo = await screen.findByRole("button", { name: "Undo" });
    await waitFor(() => {
      expect(document.activeElement).toBe(undo);
    });
  });

  it("does not jump to the first toast's Undo when a second archive is queued", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });
    archive("Beta notes");
    const firstUndo = await screen.findByRole("button", { name: "Undo" });
    await waitFor(() => {
      expect(document.activeElement).toBe(firstUndo);
    });

    archive("Alpha plans");

    // The second toast waits behind the first: focus goes to the neighbour row instead.
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("link", { name: "Gamma ideas" }));
    });
    expect(document.querySelectorAll("[data-toast-action]")).toHaveLength(1);
    expect(document.activeElement).not.toBe(firstUndo);
  });

  it("returns focus to a row after Undo closes the toast that held it", async () => {
    const backend = createFakeBackend(SEED);
    showApp(backend);
    await screen.findByRole("link", { name: "Gamma ideas" });
    archive("Beta notes");
    const undo = await screen.findByRole("button", { name: "Undo" });
    await waitFor(() => {
      expect(document.activeElement).toBe(undo);
    });

    fireEvent.click(undo);

    await screen.findByRole("link", { name: "Beta notes" });
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.closest(".shell")).not.toBeNull();
  });
});
