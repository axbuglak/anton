import type { ApiClient } from "@anton/api-client";
import type { AntonEvent, RunDto } from "@anton/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import {
  assistantMessage,
  resetEventSeq,
  runCompleted,
  runStarted,
  TEST_ASSISTANT_MESSAGE_ID,
  TEST_CONVERSATION_ID,
  TEST_RUN_ID,
} from "../testing/events.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { createScriptedRun } from "../testing/scripted-run.js";
import { ChatView } from "./ChatView.js";

// The sources chips under an answer, with the real useRun and a scripted client.

beforeEach(() => {
  resetEventSeq();
});
afterEach(cleanup);

function runDto(overrides: Partial<RunDto> = {}): RunDto {
  return {
    id: TEST_RUN_ID,
    conversationId: TEST_CONVERSATION_ID,
    status: "completed",
    startedAt: "2026-03-01T10:00:00.000Z",
    updatedAt: "2026-03-01T10:00:01.000Z",
    completedAt: "2026-03-01T10:00:01.000Z",
    error: null,
    finishReason: "stop",
    usage: null,
    userMessageId: "msg_user1",
    assistantMessageId: TEST_ASSISTANT_MESSAGE_ID,
    sources: [
      { type: "note", ref: "Projects/Plan.md", chunkId: "chk_1", contentHash: "a".repeat(64) },
    ],
    ...overrides,
  };
}

async function answerWith(getRun: ApiClient["getRun"]) {
  const run = createScriptedRun();
  const client = createFakeApiClient(undefined, {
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
    sendMessage: () => Promise.resolve({ runId: TEST_RUN_ID }),
    streamRunEvents: (runId, options) => run.stream(runId, options),
    getRun,
  });
  render(
    <ApiProvider client={client}>
      <ChatView conversationId={TEST_CONVERSATION_ID} onConversationCreated={vi.fn()} />
    </ApiProvider>,
  );
  await screen.findByText("Start the conversation");
  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "What is the plan?" } });
  await act(async () => {
    fireEvent.keyDown(box, { key: "Enter" });
    await Promise.resolve();
  });
  const push = async (...events: AntonEvent[]): Promise<void> => {
    await act(async () => {
      for (const event of events) run.push(event);
      await Promise.resolve();
    });
  };
  await push(runStarted(), assistantMessage("The plan is small."), runCompleted());
}

describe("sources under an answer", () => {
  it("shows the Used row once the run ended, linked by the assistant message id", async () => {
    const getRun = vi.fn<ApiClient["getRun"]>(() => Promise.resolve(runDto()));
    await answerWith(getRun);

    expect(await screen.findByText("Used:")).toBeTruthy();
    expect(screen.getByText("Projects/Plan.md")).toBeTruthy();
    expect(getRun).toHaveBeenCalledWith(TEST_RUN_ID, expect.anything());
  });

  it("shows no Used row for a run without sources", async () => {
    const getRun = vi.fn<ApiClient["getRun"]>(() => Promise.resolve(runDto({ sources: [] })));
    await answerWith(getRun);

    await waitFor(() => {
      expect(getRun).toHaveBeenCalled();
    });
    expect(screen.queryByText("Used:")).toBeNull();
  });

  it("leaves the answer alone when the run cannot be read", async () => {
    const getRun = vi.fn<ApiClient["getRun"]>(() => Promise.reject(new Error("down")));
    await answerWith(getRun);

    await waitFor(() => {
      expect(getRun).toHaveBeenCalled();
    });
    expect(screen.queryByText("Used:")).toBeNull();
    expect(screen.getByRole("log").textContent).toContain("The plan is small.");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
