import { NetworkError, type ApiClient } from "@anton/api-client";
import type { AntonEvent } from "@anton/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import {
  assistantMessage,
  delta,
  resetEventSeq,
  runCancelled,
  runCompleted,
  runFailed,
  runStarted,
  TEST_CONVERSATION_ID,
  TEST_RUN_ID,
} from "../testing/events.js";
import { createScriptedRun } from "../testing/scripted-run.js";
import { ApiProvider } from "../app/ApiProvider.js";
import { ChatView } from "./ChatView.js";

// Real useRun, real components, a scripted API client. Only the network is replaced.
// Waiting uses `waitFor`/`findBy*` against the real frame scheduler, never a fixed sleep.

// An existing conversation without messages and without an active run.
const EMPTY_CONVERSATION_API: Partial<ApiClient> = {
  listMessages: () => Promise.resolve({ items: [], nextCursor: null }),
  getConversation: (id) =>
    Promise.resolve({
      id,
      title: "",
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-02T03:04:05.000Z",
      archivedAt: null,
      activeRunId: null,
      retrievalEnabled: null,
    }),
};

beforeEach(() => {
  resetEventSeq();
});
afterEach(cleanup);

function setup() {
  const run = createScriptedRun();
  const sendMessage = vi.fn<ApiClient["sendMessage"]>(() =>
    Promise.resolve({ runId: TEST_RUN_ID }),
  );
  const cancelRun = vi.fn<ApiClient["cancelRun"]>(() =>
    Promise.resolve({ outcome: "cancel_requested" }),
  );
  const client = createFakeApiClient(undefined, {
    ...EMPTY_CONVERSATION_API,
    sendMessage,
    cancelRun,
    streamRunEvents: (runId, options) => run.stream(runId, options),
  });
  render(
    <ApiProvider client={client}>
      <ChatView conversationId={TEST_CONVERSATION_ID} onConversationCreated={vi.fn()} />
    </ApiProvider>,
  );
  const push = async (...events: AntonEvent[]): Promise<void> => {
    await act(async () => {
      for (const event of events) run.push(event);
      await Promise.resolve();
    });
  };
  return { push, sendMessage, cancelRun };
}

/** Waits until the history of the empty conversation is shown. */
async function historyShown(): Promise<void> {
  await screen.findByText("Start the conversation");
}

async function send(text: string): Promise<void> {
  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(box, { key: "Enter" });
    await Promise.resolve();
  });
}

describe("ChatView with the real useRun", () => {
  it("sends, streams deltas and settles on the final message", async () => {
    const { push, sendMessage } = setup();
    await historyShown();

    await send("Hello Anton");
    expect(sendMessage).toHaveBeenCalledWith(
      TEST_CONVERSATION_ID,
      "Hello Anton",
      expect.anything(),
    );
    expect(screen.getByText("Hello Anton")).toBeDefined();
    await screen.findByRole("button", { name: "Stop" });

    await push(runStarted(), delta("Hi "), delta("there"));
    await waitFor(() => {
      expect(screen.getByRole("log").textContent).toContain("Hi there");
    });

    await push(assistantMessage("Hi there"), runCompleted());
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    });
    expect(screen.getByRole("log").textContent).toContain("Hi there");
    expect(screen.getByRole("log").getAttribute("aria-busy")).toBe("false");
  });

  it("cancels a run and shows the stopped state", async () => {
    const { push, cancelRun } = setup();
    await historyShown();
    await send("Long question");
    await push(runStarted(), delta("Partial"));
    await waitFor(() => {
      expect(screen.getByRole("log").textContent).toContain("Partial");
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      await Promise.resolve();
    });
    expect(cancelRun).toHaveBeenCalledWith(TEST_RUN_ID, expect.anything());

    await push(runCancelled());
    await screen.findByText("Stopped");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("shows a failure and retries with the same text", async () => {
    const { push, sendMessage } = setup();
    await historyShown();
    await send("Please answer");
    await push(runStarted(), runFailed());

    await screen.findByRole("alert");
    const retry = screen.getByRole("button", { name: "Try again" });

    await act(async () => {
      fireEvent.click(retry);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledTimes(2);
    });
    expect(sendMessage).toHaveBeenLastCalledWith(
      TEST_CONVERSATION_ID,
      "Please answer",
      expect.anything(),
    );
  });

  it("keeps a network failure on send recoverable", async () => {
    const run = createScriptedRun();
    const sendMessage = vi
      .fn<() => Promise<{ runId: string }>>()
      .mockRejectedValueOnce(new NetworkError());
    const client = createFakeApiClient(undefined, {
      ...EMPTY_CONVERSATION_API,
      sendMessage,
      streamRunEvents: (runId, options) => run.stream(runId, options),
    });
    render(
      <ApiProvider client={client}>
        <ChatView conversationId={TEST_CONVERSATION_ID} onConversationCreated={vi.fn()} />
      </ApiProvider>,
    );
    await historyShown();

    await send("Will fail");

    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});
