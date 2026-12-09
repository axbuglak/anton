import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, UseRunOptions, UseRunResult } from "./chat-types.js";
import { ChatView } from "./ChatView.js";
import { useRun } from "./use-run.js";

vi.mock("./use-run.js", () => ({ useRun: vi.fn() }));
vi.mock("./markdown/Markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <div data-testid="markdown">{text}</div>,
}));

const useRunMock = vi.mocked(useRun);

function runResult(overrides: Partial<UseRunResult> = {}) {
  const spies = {
    send: vi.fn<UseRunResult["send"]>(() => Promise.resolve({ accepted: true })),
    cancel: vi.fn(),
    retry: vi.fn(),
    reloadHistory: vi.fn(),
  };
  const result: UseRunResult = {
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
    send: spies.send,
    cancel: spies.cancel,
    retry: spies.retry,
    reloadHistory: spies.reloadHistory,
    ...overrides,
  };
  return { ...result, spies };
}

function message(key: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { key, id: key, role: "assistant", status: "complete", text: key, ...overrides };
}

function show(result: UseRunResult) {
  useRunMock.mockReturnValue(result);
  return render(<ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />);
}

beforeEach(() => {
  useRunMock.mockReset();
});
afterEach(cleanup);

describe("ChatView with a stubbed run", () => {
  it("passes the conversation id and the creation callback to useRun", () => {
    const onConversationCreated = vi.fn();
    useRunMock.mockReturnValue(runResult());

    render(<ChatView conversationId="conv_A" onConversationCreated={onConversationCreated} />);

    const options: UseRunOptions | undefined = useRunMock.mock.calls[0]?.[0];
    expect(options?.conversationId).toBe("conv_A");
    options?.onConversationCreated("conv_NEW");
    expect(onConversationCreated).toHaveBeenCalledExactlyOnceWith("conv_NEW");
  });

  it("shows the empty state, the composer and no Stop button when idle", () => {
    show(runResult());

    expect(screen.getByText("Start the conversation")).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("sends the typed message through useRun", async () => {
    const result = runResult();
    show(result);
    const box = screen.getByRole("textbox", { name: "Message" });

    fireEvent.change(box, { target: { value: "hello" } });
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter" });
      await Promise.resolve();
    });

    expect(result.spies.send).toHaveBeenCalledExactlyOnceWith("hello");
  });

  it.each(["sending", "streaming"] as const)(
    "is busy while %s: Send disabled, Stop cancels",
    (status) => {
      const result = runResult({
        status,
        messages: [
          message("u", { role: "user", status: "complete" }),
          message("a", { status: "streaming" }),
        ],
      });
      show(result);

      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
      expect(screen.getByRole("log").getAttribute("aria-busy")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      expect(result.spies.cancel).toHaveBeenCalledOnce();
    },
  );

  it("blocks sending and says why while the history loads", () => {
    const result = runResult({ historyState: "loading", canSend: false });
    show(result);

    expect(screen.getAllByText("Loading conversation…").length).toBeGreaterThan(0);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  });

  it("blocks sending while the run says it cannot send", () => {
    show(runResult({ canSend: false }));
    const box = screen.getByRole("textbox", { name: "Message" });

    fireEvent.change(box, { target: { value: "hello" } });

    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  });

  it("shows Stopping… while a cancel is in flight", () => {
    show(runResult({ status: "streaming", isStopping: true }));

    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Stopping…" }).disabled).toBe(
      true,
    );
  });

  it("shows a failure with a visible alert and a working Try again", () => {
    const result = runResult({
      status: "failed",
      canRetry: true,
      error: {
        message: "The model service is not available right now.",
        retryable: true,
        code: "unavailable",
      },
      messages: [message("a", { status: "failed", text: "" })],
    });
    show(result);

    expect(screen.getByRole("alert").textContent).toContain("not available right now");
    expect(screen.getByText("No answer was produced.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(result.spies.retry).toHaveBeenCalledOnce();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  });

  it("offers only Reload for a lost connection", () => {
    const result = runResult({
      status: "failed",
      canRetry: true,
      error: {
        message: "The connection to Anton was lost.",
        retryable: false,
        code: "connection_lost",
      },
    });
    show(result);

    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));

    expect(result.spies.reloadHistory).toHaveBeenCalledOnce();
  });

  it("returns focus to the message box after Try again clears the error", () => {
    const error = {
      message: "The model service is not available right now.",
      retryable: true,
      code: "unavailable",
    } as const;
    useRunMock.mockReturnValue(runResult({ status: "failed", canRetry: true, error }));
    const { rerender } = render(
      <ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />,
    );
    screen.getByRole("button", { name: "Try again" }).focus();

    useRunMock.mockReturnValue(runResult({ status: "sending" }));
    rerender(<ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />);

    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("shows Reconnecting… while the stream reattaches", () => {
    show(runResult({ status: "streaming", isReconnecting: true }));

    expect(screen.getByText("Reconnecting…")).toBeDefined();
  });

  it("offers a reload when the history failed to load", () => {
    const result = runResult({ historyState: "error" });
    show(result);

    fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));

    expect(result.spies.reloadHistory).toHaveBeenCalledOnce();
  });

  it("announces the end of a run once, without the answer text", () => {
    useRunMock.mockReturnValue(runResult({ status: "streaming" }));
    const { rerender, container } = render(
      <ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />,
    );
    const live = container.querySelector<HTMLElement>(".visually-hidden[aria-live]");
    expect(live?.textContent).toBe("");

    useRunMock.mockReturnValue(
      runResult({ status: "completed", messages: [message("a", { text: "secret answer" })] }),
    );
    rerender(<ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />);

    expect(live?.textContent).toBe("Answer complete");
  });

  it("returns focus to the message box when the run ends while Stop had focus", () => {
    useRunMock.mockReturnValue(runResult({ status: "streaming" }));
    const { rerender } = render(
      <ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />,
    );
    screen.getByRole("button", { name: "Stop" }).focus();

    useRunMock.mockReturnValue(runResult({ status: "cancelled" }));
    rerender(<ChatView conversationId="conv_A" onConversationCreated={vi.fn()} />);

    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("adds no role=status region of its own", () => {
    show(runResult({ status: "streaming", isReconnecting: true }));

    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("ChatView additions for routing", () => {
  it("shows the not-found content instead of the list and the composer", () => {
    useRunMock.mockReturnValue(runResult({ historyState: "not_found", canSend: false }));
    render(
      <ChatView
        conversationId="conv_A"
        onConversationCreated={vi.fn()}
        notFound={<p>gone for good</p>}
      />,
    );

    expect(screen.getByText("gone for good")).toBeDefined();
    expect(screen.queryByRole("log")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
  });

  it("ignores the not-found content while the conversation exists", () => {
    useRunMock.mockReturnValue(runResult());
    render(
      <ChatView
        conversationId="conv_A"
        onConversationCreated={vi.fn()}
        notFound={<p>gone for good</p>}
      />,
    );

    expect(screen.queryByText("gone for good")).toBeNull();
    expect(screen.getByRole("log")).toBeDefined();
  });

  describe("onConversationActivity", () => {
    async function typeAndSend(text: string): Promise<void> {
      const box = screen.getByRole("textbox", { name: "Message" });
      fireEvent.change(box, { target: { value: text } });
      await act(async () => {
        fireEvent.keyDown(box, { key: "Enter" });
        await Promise.resolve();
      });
    }

    function renderWithActivity(result: UseRunResult, onConversationActivity: () => void) {
      useRunMock.mockReturnValue(result);
      const view = render(
        <ChatView
          conversationId="conv_A"
          onConversationCreated={vi.fn()}
          onConversationActivity={onConversationActivity}
        />,
      );
      return {
        showStatus: (next: UseRunResult) => {
          useRunMock.mockReturnValue(next);
          view.rerender(
            <ChatView
              conversationId="conv_A"
              onConversationCreated={vi.fn()}
              onConversationActivity={onConversationActivity}
            />,
          );
        },
      };
    }

    it("fires after a send was accepted", async () => {
      const onActivity = vi.fn();
      renderWithActivity(runResult(), onActivity);

      await typeAndSend("hello");

      expect(onActivity).toHaveBeenCalledOnce();
    });

    it("does not fire for a send that was not accepted", async () => {
      const onActivity = vi.fn();
      const result = runResult({ send: () => Promise.resolve({ accepted: false }) });
      renderWithActivity(result, onActivity);

      await typeAndSend("hello");

      expect(onActivity).not.toHaveBeenCalled();
    });

    it.each(["completed", "failed", "cancelled"] as const)(
      "fires when the run moves into %s",
      (terminal) => {
        const onActivity = vi.fn();
        const view = renderWithActivity(runResult({ status: "streaming" }), onActivity);
        expect(onActivity).not.toHaveBeenCalled();

        view.showStatus(runResult({ status: terminal }));

        expect(onActivity).toHaveBeenCalledOnce();
      },
    );

    it("fires once per transition, not on every render", () => {
      const onActivity = vi.fn();
      const view = renderWithActivity(runResult({ status: "streaming" }), onActivity);

      view.showStatus(runResult({ status: "completed" }));
      view.showStatus(runResult({ status: "completed", canSend: false }));

      expect(onActivity).toHaveBeenCalledOnce();
    });

    it("does not fire on mount, even when the run is already terminal", () => {
      const onActivity = vi.fn();
      renderWithActivity(runResult({ status: "completed" }), onActivity);

      expect(onActivity).not.toHaveBeenCalled();
    });

    it("does not fire when the run goes back to idle or starts", () => {
      const onActivity = vi.fn();
      const view = renderWithActivity(runResult({ status: "completed" }), onActivity);

      view.showStatus(runResult({ status: "idle" }));
      view.showStatus(runResult({ status: "sending" }));
      view.showStatus(runResult({ status: "streaming" }));

      expect(onActivity).not.toHaveBeenCalled();
    });
  });

  describe("composerKey", () => {
    function renderKeyed(composerKey: number) {
      useRunMock.mockReturnValue(runResult());
      const ui = (key: number) => (
        <ChatView conversationId="conv_A" onConversationCreated={vi.fn()} composerKey={key} />
      );
      const view = render(ui(composerKey));
      return {
        change: (key: number) => {
          view.rerender(ui(key));
        },
      };
    }

    it("keeps the draft while the key stays the same", () => {
      const view = renderKeyed(1);
      const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
      fireEvent.change(box, { target: { value: "draft" } });

      view.change(1);

      expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe(
        "draft",
      );
    });

    it("clears the draft when the key changes", () => {
      const view = renderKeyed(1);
      const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
      fireEvent.change(box, { target: { value: "draft" } });

      view.change(2);

      expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }).value).toBe("");
    });

    it("keeps the message list mounted when the key changes", () => {
      const view = renderKeyed(1);
      const log = screen.getByRole("log");

      view.change(2);

      expect(screen.getByRole("log")).toBe(log);
    });
  });

  it("focuses the composer when asked to and reports it as handled", () => {
    const onFocusHandled = vi.fn();
    useRunMock.mockReturnValue(runResult());

    render(
      <ChatView
        conversationId="conv_A"
        onConversationCreated={vi.fn()}
        focusRequested
        onFocusHandled={onFocusHandled}
      />,
    );

    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
    expect(onFocusHandled).toHaveBeenCalledOnce();
  });
});
