import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatError, RunStatus, UseRunResult } from "./chat-types.js";
import { ChatView } from "./ChatView.js";
import { RunAnnouncer } from "./RunAnnouncer.js";
import { useRun } from "./use-run.js";

vi.mock("./use-run.js", () => ({ useRun: vi.fn() }));
vi.mock("./markdown/Markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <div>{text}</div>,
}));

afterEach(cleanup);

const ERROR: ChatError = {
  message: "The model service is not available right now.",
  retryable: true,
  code: "unavailable",
};

function region(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>("[aria-live]");
  if (element === null) throw new Error("no live region");
  return element;
}

function renderAt(status: RunStatus) {
  const view = render(<RunAnnouncer status={status} />);
  return {
    ...view,
    set: (next: RunStatus) => {
      view.rerender(<RunAnnouncer status={next} />);
    },
    text: () => region(view.container).textContent,
  };
}

describe("RunAnnouncer", () => {
  it("is a polite, atomic, visually hidden live region without the status role", () => {
    const { container } = renderAt("idle");

    const live = region(container);
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.getAttribute("aria-atomic")).toBe("true");
    expect(live.className).toContain("visually-hidden");
    expect(container.querySelector("[role]")).toBeNull();
  });

  it("is empty before anything happened, including on a conversation that is already idle", () => {
    expect(renderAt("idle").text()).toBe("");
  });

  it("announces a run that waits for the user's approval", () => {
    const view = renderAt("streaming");

    view.set("awaiting_approval");

    expect(view.text()).toBe("Waiting for your approval");
  });

  it("announces the transitions only", () => {
    const view = renderAt("idle");

    view.set("sending");
    expect(view.text()).toBe("Assistant is answering");
    view.set("streaming");
    expect(view.text()).toBe("Assistant is answering");
    view.set("completed");
    expect(view.text()).toBe("Answer complete");
    view.set("sending");
    view.set("cancelled");
    expect(view.text()).toBe("Answer stopped");
    view.set("sending");
    view.set("failed");
    expect(view.text()).toBe("Answer failed");
  });
});

describe("RunAnnouncer inside ChatView", () => {
  const useRunMock = vi.mocked(useRun);

  function result(overrides: Partial<UseRunResult>): UseRunResult {
    return {
      messages: [],
      status: "idle",
      sources: null,
      error: null,
      isStopping: false,
      isReconnecting: false,
      historyState: "ready",
      historyTrimmed: false,
      canRetry: false,
      canSend: true,
      send: () => Promise.resolve({ accepted: true }),
      cancel: vi.fn(),
      retry: vi.fn(),
      reloadHistory: vi.fn(),
      ...overrides,
    };
  }

  function chat() {
    return <ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />;
  }

  function liveRegion(container: HTMLElement): HTMLElement {
    const element = container.querySelector<HTMLElement>(".visually-hidden[aria-live]");
    if (element === null) throw new Error("no live region");
    return element;
  }

  beforeEach(() => {
    useRunMock.mockReset();
  });

  it("does not touch the live region while the answer grows delta by delta", () => {
    const answer = (text: string) => ({
      key: "a",
      id: null,
      role: "assistant" as const,
      status: "streaming" as const,
      text,
    });
    useRunMock.mockReturnValue(result({ status: "streaming", messages: [answer("a")] }));
    const { container, rerender } = render(chat());
    const live = liveRegion(container);
    const before = live.textContent;
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(live, { childList: true, characterData: true, subtree: true });

    for (let length = 2; length <= 51; length++) {
      useRunMock.mockReturnValue(
        result({ status: "streaming", messages: [answer("a".repeat(length))] }),
      );
      rerender(chat());
    }

    // The streamed text itself did reach the page, so the deltas really were rendered.
    expect(screen.getByText("a".repeat(51))).toBeDefined();
    expect(live.textContent).toBe(before);
    expect(live.textContent).not.toContain("aaa");
    expect([...mutations, ...observer.takeRecords()]).toHaveLength(0);
    observer.disconnect();
  });

  it("announces a failure without repeating the alert text", () => {
    useRunMock.mockReturnValue(result({ status: "streaming" }));
    const { container, rerender } = render(chat());

    useRunMock.mockReturnValue(result({ status: "failed", error: ERROR }));
    rerender(chat());

    expect(liveRegion(container).textContent).toBe("Answer failed");
    expect(screen.getByRole("alert").textContent).toContain(ERROR.message);
    const everything = container.textContent;
    expect(everything.split(ERROR.message)).toHaveLength(2);
  });
});

describe("RunAnnouncer tool failures", () => {
  it("announces only a rise in failed tool calls, not other changes", () => {
    const view = render(<RunAnnouncer status="streaming" failedToolCalls={0} />);
    const text = () => region(view.container).textContent;
    expect(text()).toBe("");

    view.rerender(<RunAnnouncer status="streaming" failedToolCalls={1} />);
    expect(text()).toBe("A tool call failed");

    view.rerender(<RunAnnouncer status="streaming" failedToolCalls={0} />);
    expect(text()).toBe("A tool call failed");
  });
});
