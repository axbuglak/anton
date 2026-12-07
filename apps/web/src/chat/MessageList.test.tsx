import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, HistoryState } from "./chat-types.js";
import { MessageList, type MessageListProps } from "./MessageList.js";

vi.mock("./markdown/Markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <div data-testid="markdown">{text}</div>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** jsdom has no ResizeObserver: record the callbacks and let a test fire them. */
function stubResizeObserver() {
  const observed: Element[] = [];
  const callbacks: (() => void)[] = [];
  const disconnect = vi.fn();
  class FakeResizeObserver {
    constructor(callback: () => void) {
      callbacks.push(callback);
    }
    observe(target: Element): void {
      observed.push(target);
    }
    unobserve(): void {}
    disconnect = disconnect;
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  return {
    observed,
    disconnect,
    fire: () => {
      act(() => {
        for (const callback of callbacks) callback();
      });
    },
  };
}

function msg(key: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { key, id: key, role: "assistant", status: "complete", text: key, ...overrides };
}

const baseProps: MessageListProps = {
  messages: [],
  busy: false,
  historyState: "ready",
  historyTrimmed: false,
  onReloadHistory: vi.fn(),
};

interface Metrics {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
}

/** jsdom does no layout: give the scroller fixed numbers and record what the code does to it. */
function mockScroller(element: HTMLElement, metrics: Metrics) {
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    get: () => metrics.clientHeight,
  });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => metrics.scrollTop,
    set: (value: number) => {
      metrics.scrollTop = value;
    },
  });
  const scrollTo = vi.fn((options: ScrollToOptions) => {
    metrics.scrollTop = options.top ?? 0;
  });
  Object.defineProperty(element, "scrollTo", { configurable: true, value: scrollTo });
  return scrollTo;
}

function renderList(overrides: Partial<MessageListProps> = {}) {
  const view = render(<MessageList {...baseProps} {...overrides} />);
  const log = screen.getByRole("log", { name: "Conversation" });
  return {
    log,
    update: (next: Partial<MessageListProps>) => {
      view.rerender(<MessageList {...baseProps} {...overrides} {...next} />);
    },
  };
}

function scrollTo(log: HTMLElement, metrics: Metrics, top: number): void {
  metrics.scrollTop = top;
  fireEvent.scroll(log);
}

describe("MessageList with a conversation that is not found", () => {
  it("shows neither the empty state nor an error", () => {
    renderList({ historyState: "not_found" });

    expect(screen.queryByText("Start the conversation")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("MessageList semantics", () => {
  it("is a named log that does not announce on its own", () => {
    const { log } = renderList({ messages: [msg("a")] });

    expect(log.getAttribute("aria-live")).toBe("off");
    expect(log.getAttribute("aria-busy")).toBe("false");
    expect(log.tabIndex).toBe(0);
  });

  it("is busy while a run is active", () => {
    const { log } = renderList({ busy: true });

    expect(log.getAttribute("aria-busy")).toBe("true");
  });

  it("is not a status region", () => {
    renderList({ messages: [msg("a")] });

    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the empty state for a ready, empty conversation", () => {
    renderList();

    expect(screen.getByText("Start the conversation")).toBeDefined();
  });

  it("shows a loading state without the empty state", () => {
    renderList({ historyState: "loading" });

    expect(screen.getByText("Loading conversation…")).toBeDefined();
    expect(screen.queryByText("Start the conversation")).toBeNull();
  });

  it("shows a load error with a Reload action that is not destructive", () => {
    const onReloadHistory = vi.fn();
    renderList({ historyState: "error" as HistoryState, onReloadHistory });

    expect(screen.getByRole("alert").textContent).toContain("could not be loaded");
    fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));
    expect(onReloadHistory).toHaveBeenCalledOnce();
  });

  it("tells the user when some messages are not shown, without saying which", () => {
    renderList({ messages: [msg("a")], historyTrimmed: true });

    expect(screen.getByText("Some messages are not shown.")).toBeDefined();
    expect(screen.queryByText(/Earlier/)).toBeNull();
  });

  it("does not show the trimmed notice normally", () => {
    renderList({ messages: [msg("a")] });

    expect(screen.queryByText("Some messages are not shown.")).toBeNull();
  });

  it("renders user text as plain text and assistant text through Markdown", () => {
    renderList({
      messages: [msg("u", { role: "user", text: "**x** <b>y</b>" }), msg("a", { text: "**z**" })],
    });

    expect(screen.getByText("**x** <b>y</b>")).toBeDefined();
    expect(screen.getAllByTestId("markdown")).toHaveLength(1);
    expect(screen.getByTestId("markdown").textContent).toBe("**z**");
  });
});

describe("MessageList scrolling", () => {
  const metrics = (): Metrics => ({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });

  it("pins to the bottom while the user is near it as the last message grows", () => {
    const m = metrics();
    const { log, update } = renderList({
      messages: [msg("a", { status: "streaming", text: "x" })],
    });
    mockScroller(log, m);
    scrollTo(log, m, 590);

    m.scrollHeight = 1200;
    update({ messages: [msg("a", { status: "streaming", text: "xx" })] });

    expect(m.scrollTop).toBe(1200);
  });

  it("leaves the position alone after the user scrolled up", () => {
    const m = metrics();
    const { log, update } = renderList({
      messages: [msg("a", { status: "streaming", text: "x" })],
    });
    mockScroller(log, m);
    scrollTo(log, m, 100);

    m.scrollHeight = 1200;
    update({ messages: [msg("a", { status: "streaming", text: "xx" })] });

    expect(m.scrollTop).toBe(100);
  });

  it("sticks again once the user scrolls back near the bottom", () => {
    const m = metrics();
    const { log, update } = renderList({ messages: [msg("a", { text: "x" })] });
    mockScroller(log, m);
    scrollTo(log, m, 100);
    scrollTo(log, m, 530);

    m.scrollHeight = 1300;
    update({ messages: [msg("a", { text: "xx" })] });

    expect(m.scrollTop).toBe(1300);
  });

  it("treats the threshold of 80 px as near", () => {
    const m = metrics();
    const { log } = renderList({ messages: [msg("a")] });
    mockScroller(log, m);

    scrollTo(log, m, 520);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    scrollTo(log, m, 519);
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeDefined();
  });

  it("shows Jump to latest only when scrolled up and there are messages, and it scrolls down", () => {
    const m = metrics();
    const { log } = renderList({ messages: [msg("a")] });
    const scroll = mockScroller(log, m);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    scrollTo(log, m, 0);
    const jump = screen.getByRole("button", { name: "Jump to latest" });
    expect((jump as HTMLButtonElement).type).toBe("button");
    fireEvent.click(jump);

    expect(m.scrollTop).toBe(1000);
    expect(scroll).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("moves focus to the log when Jump to latest is activated, so it is not dropped", () => {
    const m = metrics();
    const { log } = renderList({ messages: [msg("a")] });
    mockScroller(log, m);
    scrollTo(log, m, 0);
    const jump = screen.getByRole("button", { name: "Jump to latest" });
    jump.focus();

    fireEvent.click(jump);

    expect(document.activeElement).toBe(log);
  });

  it("does not show Jump to latest for an empty list", () => {
    const m = metrics();
    const { log } = renderList();
    mockScroller(log, m);

    scrollTo(log, m, 0);

    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("scrolls immediately, never with a smooth animation that would fight onScroll", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: !query.includes("reduce") }));
    const m = metrics();
    const { log } = renderList({ messages: [msg("a")] });
    const scroll = mockScroller(log, m);
    scrollTo(log, m, 0);

    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));

    expect(m.scrollTop).toBe(1000);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("sticks to the bottom when the user sends a message, even after scrolling up", () => {
    const m = metrics();
    const { log, update } = renderList({ messages: [msg("a")] });
    const scroll = mockScroller(log, m);
    scrollTo(log, m, 0);

    m.scrollHeight = 1100;
    act(() => {
      update({ messages: [msg("a"), msg("u", { role: "user", status: "sending", id: null })] });
    });

    expect(m.scrollTop).toBe(1100);
    expect(scroll).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("does not move focus when sending scrolls to the bottom", () => {
    const m = metrics();
    const { log, update } = renderList({ messages: [msg("a")] });
    mockScroller(log, m);
    scrollTo(log, m, 0);
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();

    act(() => {
      update({ messages: [msg("a"), msg("u", { role: "user", status: "sending", id: null })] });
    });

    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("pins a newly opened conversation even though the previous one was scrolled up", () => {
    const m = metrics();
    const { log, update } = renderList({ messages: [msg("old1"), msg("old2")] });
    mockScroller(log, m);
    scrollTo(log, m, 0);

    update({ messages: [], historyState: "loading" });
    m.scrollHeight = 3000;
    update({ messages: [msg("new1"), msg("new2")], historyState: "ready" });

    expect(m.scrollTop).toBe(3000);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });
});

describe("MessageList resizing", () => {
  const metrics = (): Metrics => ({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });

  it("re-pins when the content grows by itself while the list is pinned", () => {
    const observer = stubResizeObserver();
    const m = metrics();
    const { log } = renderList({ messages: [msg("a")] });
    mockScroller(log, m);
    scrollTo(log, m, 600);

    m.scrollHeight = 1500;
    observer.fire();

    expect(m.scrollTop).toBe(1500);
  });

  it("leaves a list the user scrolled up alone when it resizes", () => {
    const observer = stubResizeObserver();
    const m = metrics();
    const { log } = renderList({ messages: [msg("a")] });
    mockScroller(log, m);
    scrollTo(log, m, 100);

    m.scrollHeight = 1500;
    observer.fire();

    expect(m.scrollTop).toBe(100);
  });

  it("observes the list and its content, and stops on unmount", () => {
    const observer = stubResizeObserver();
    const { log } = renderList({ messages: [msg("a")] });

    expect(observer.observed).toContain(log);
    expect(observer.observed).toContain(log.firstElementChild);
    cleanup();
    expect(observer.disconnect).toHaveBeenCalled();
  });

  it("works without ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined);

    expect(() => renderList({ messages: [msg("a")] })).not.toThrow();
  });
});

describe("MessageList working indicator", () => {
  const user: ChatMessage = { key: "u", id: "u", role: "user", status: "complete", text: "Hi" };
  const answering: ChatMessage = {
    key: "a",
    id: "a",
    role: "assistant",
    status: "streaming",
    text: "Par",
  };

  it("says Working… while a run is busy and no answer text streams yet", () => {
    renderList({ messages: [user], busy: true });

    expect(screen.getByText("Working…")).toBeTruthy();
  });

  it("hides it once the answer streams, and when idle", () => {
    const { update } = renderList({ messages: [user, answering], busy: true });
    expect(screen.queryByText("Working…")).toBeNull();

    update({ messages: [user], busy: false });
    expect(screen.queryByText("Working…")).toBeNull();
  });
});
