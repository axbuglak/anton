import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "./chat-types.js";
import { MessageBubble } from "./MessageBubble.js";

// The real renderer has its own tests. Here it only has to be the thing the assistant bubble uses.
vi.mock("./markdown/Markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <div data-testid="markdown">{text}</div>,
}));

afterEach(cleanup);

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    key: "k1",
    id: "msg_1",
    role: "assistant",
    status: "complete",
    text: "Hi",
    ...overrides,
  };
}

describe("MessageBubble", () => {
  it("labels the speaker for screen readers", () => {
    const { rerender, container } = render(<MessageBubble message={message({ role: "user" })} />);
    expect(container.querySelector(".visually-hidden")?.textContent).toBe("You said:");

    rerender(<MessageBubble message={message()} />);
    expect(container.querySelector(".visually-hidden")?.textContent).toBe("Assistant said:");
  });

  it.each(["**bold**", "<b>x</b>", "# heading", "[a](https://example.com)"])(
    "shows the user's text %s as plain text, not as Markdown or HTML",
    (text) => {
      const { container } = render(<MessageBubble message={message({ role: "user", text })} />);

      expect(screen.queryByTestId("markdown")).toBeNull();
      expect(container.querySelector(".message__text")?.textContent).toBe(text);
      expect(container.querySelector("b, strong, h1, a")).toBeNull();
    },
  );

  it("renders the assistant's text through Markdown", () => {
    render(<MessageBubble message={message({ text: "**x**" })} />);

    expect(screen.getByTestId("markdown").textContent).toBe("**x**");
  });

  it("marks a local message as sending", () => {
    const { container } = render(
      <MessageBubble message={message({ role: "user", status: "sending", id: null })} />,
    );

    expect(screen.getByText("Sending…")).toBeDefined();
    expect(container.querySelector(".message")?.getAttribute("data-status")).toBe("sending");
  });

  it("marks a streaming bubble busy", () => {
    const { container } = render(<MessageBubble message={message({ status: "streaming" })} />);

    expect(container.querySelector(".message")?.getAttribute("aria-busy")).toBe("true");
  });

  it("does not mark a finished bubble busy and shows no status label", () => {
    const { container } = render(<MessageBubble message={message()} />);

    expect(container.querySelector(".message")?.hasAttribute("aria-busy")).toBe(false);
    expect(container.querySelector(".message__status")).toBeNull();
  });

  it("labels a failed message and explains an empty one", () => {
    render(<MessageBubble message={message({ status: "failed", text: "" })} />);

    expect(screen.getByText("Failed")).toBeDefined();
    expect(screen.getByText("No answer was produced.")).toBeDefined();
  });

  it("keeps the partial text of a failed message", () => {
    render(<MessageBubble message={message({ status: "failed", text: "partial" })} />);

    expect(screen.getByTestId("markdown").textContent).toBe("partial");
    expect(screen.queryByText("No answer was produced.")).toBeNull();
  });

  it("labels a cancelled message", () => {
    render(<MessageBubble message={message({ status: "cancelled", text: "part" })} />);

    expect(screen.getByText("Stopped")).toBeDefined();
  });

  it("shows no empty bubble while the first delta is awaited", () => {
    const { container } = render(
      <MessageBubble message={message({ status: "streaming", text: "" })} />,
    );

    expect(container.querySelector(".message__bubble")).toBeNull();
  });
});

describe("MessageBubble tool activity", () => {
  it("shows the tool rows of an assistant turn even when it has no text", () => {
    const { container } = render(
      <MessageBubble
        message={message({
          text: "",
          toolCalls: [
            {
              key: "call_1",
              toolName: "system.get_time",
              status: "done",
              durationMs: 3,
              argumentsPreview: "{}",
              resultPreview: "<img src=x onerror=alert(1)> **x**",
            },
          ],
        })}
      />,
    );

    expect(screen.getByText("system.get_time")).toBeTruthy();
    expect(container.querySelector(".message__bubble")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByTestId("markdown")).toBeNull();
  });
});
