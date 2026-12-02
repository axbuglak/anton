import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseRunOptions, UseRunResult } from "./chat-types.js";
import { ChatController } from "./ChatController.js";
import { useRun } from "./use-run.js";

vi.mock("./use-run.js", () => ({ useRun: vi.fn() }));
vi.mock("./markdown/Markdown.js", () => ({ Markdown: () => null }));

const useRunMock = vi.mocked(useRun);

const IDLE: UseRunResult = {
  messages: [],
  status: "idle",
  error: null,
  isStopping: false,
  isReconnecting: false,
  historyState: "ready",
  historyTrimmed: false,
  canRetry: false,
  canSend: true,
  send: () => Promise.resolve({ accepted: true }),
  cancel: () => undefined,
  retry: () => undefined,
  reloadHistory: () => undefined,
};

beforeEach(() => {
  useRunMock.mockReset();
  useRunMock.mockReturnValue(IDLE);
});
afterEach(cleanup);

function lastOptions(): UseRunOptions {
  const options = useRunMock.mock.lastCall?.[0];
  if (options === undefined) throw new Error("useRun was not called");
  return options;
}

describe("ChatController", () => {
  it("starts without a conversation", () => {
    render(<ChatController />);

    expect(screen.getByRole("log", { name: "Conversation" })).toBeDefined();
    expect(lastOptions().conversationId).toBeNull();
  });

  it("opens the conversation that the first message created", () => {
    const { rerender } = render(<ChatController />);

    // useRun calls this from an event handler, outside of render.
    lastOptions().onConversationCreated("conv_NEW");
    rerender(<ChatController />);

    expect(lastOptions().conversationId).toBe("conv_NEW");
  });
});
