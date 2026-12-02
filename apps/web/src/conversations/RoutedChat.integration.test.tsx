import { ApiError, type ApiClient } from "@anton/api-client";
import type { ConversationDto, MessageDto } from "@anton/shared";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { conversationDto, messageDto } from "../testing/chat-fixtures.js";
import {
  assistantMessage,
  delta,
  resetEventSeq,
  runCompleted,
  runStarted,
  TEST_ASSISTANT_MESSAGE_ID,
  TEST_RUN_ID,
  TEST_USER_MESSAGE_ID,
} from "../testing/events.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { renderWithRouter } from "../testing/render-with-router.js";
import { createScriptedRun } from "../testing/scripted-run.js";
import { Link } from "../routing/Link.js";
import { ComposerFocusProvider, useFocusComposer } from "./composer-focus.js";
import { RoutedChat } from "./RoutedChat.js";

// Real RoutedChat, ChatView, useRun and router over the jsdom history. Only the API is scripted.

const CONVERSATION_A = "conv_AAA111";
const CONVERSATION_B = "conv_BBB222";
const CREATED_ID = "conv_NEW111";
const UNKNOWN_ID = "conv_GONE999";

beforeEach(() => {
  resetEventSeq();
});
afterEach(cleanup);

function notFoundError(): ApiError {
  return new ApiError({ code: "conversation_not_found", status: 404, requestId: "req_1" });
}

interface ServerConversation {
  activeRunId: string | null;
  messages: MessageDto[];
}

interface SetupOptions {
  readonly conversations?: Readonly<Record<string, Partial<ServerConversation>>>;
}

function createHarness({ conversations = {} }: SetupOptions = {}) {
  const server = new Map<string, ServerConversation>(
    Object.entries(conversations).map(([id, value]) => [
      id,
      { activeRunId: null, messages: [], ...value },
    ]),
  );
  const run = createScriptedRun();
  const getConversation = vi.fn((id: string): Promise<ConversationDto> => {
    const found = server.get(id);
    return found === undefined
      ? Promise.reject(notFoundError())
      : Promise.resolve(conversationDto({ id, activeRunId: found.activeRunId }));
  });
  const listMessages = vi.fn((id: string) =>
    Promise.resolve({ items: server.get(id)?.messages ?? [], nextCursor: null }),
  );
  const createConversation = vi.fn(() => {
    server.set(CREATED_ID, { activeRunId: null, messages: [] });
    return Promise.resolve(conversationDto({ id: CREATED_ID }));
  });
  const sendMessage = vi.fn<ApiClient["sendMessage"]>(() =>
    Promise.resolve({ runId: TEST_RUN_ID }),
  );
  const cancelRun = vi.fn<ApiClient["cancelRun"]>(() =>
    Promise.resolve({ outcome: "cancel_requested" }),
  );
  const streamRunEvents = vi.fn((runId: string, options?: Parameters<typeof run.stream>[1]) =>
    run.stream(runId, options),
  );
  const getHealth = vi.fn(() => Promise.reject(new Error("health is not used here")));
  const client = createFakeApiClient(getHealth, {
    getConversation,
    listMessages,
    createConversation,
    sendMessage,
    cancelRun,
    streamRunEvents,
  });
  const apiCalls = [getHealth, getConversation, listMessages, createConversation, sendMessage];
  return {
    client,
    server,
    run,
    getConversation,
    listMessages,
    createConversation,
    sendMessage,
    cancelRun,
    streamRunEvents,
    totalApiCalls: () => apiCalls.reduce((total, spy) => total + spy.mock.calls.length, 0),
  };
}

type Harness = ReturnType<typeof createHarness>;

function FocusButton() {
  const focusComposer = useFocusComposer();
  return (
    <button type="button" onClick={focusComposer}>
      focus the composer
    </button>
  );
}

function App({ harness, onActivity }: { harness: Harness; onActivity: () => void }) {
  return (
    <ApiProvider client={harness.client}>
      <ComposerFocusProvider>
        <nav aria-label="stub sidebar">
          <Link to={{ kind: "home" }}>go home</Link>
          <Link to={{ kind: "conversation", id: CONVERSATION_A }}>open A</Link>
          <Link to={{ kind: "conversation", id: CONVERSATION_B }}>open B</Link>
          <FocusButton />
        </nav>
        <RoutedChat onConversationActivity={onActivity} />
      </ComposerFocusProvider>
    </ApiProvider>
  );
}

function show(harness: Harness, path: string) {
  const onActivity = vi.fn();
  const view = renderWithRouter(<App harness={harness} onActivity={onActivity} />, { path });
  return { ...view, onActivity };
}

function box(): HTMLTextAreaElement {
  return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
}

async function send(text: string): Promise<void> {
  fireEvent.change(box(), { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(box(), { key: "Enter" });
    await Promise.resolve();
  });
}

async function push(harness: Harness, ...events: Parameters<Harness["run"]["push"]>[0][]) {
  await act(async () => {
    for (const event of events) harness.run.push(event);
    await Promise.resolve();
  });
}

function click(name: string): void {
  fireEvent.click(screen.getByRole("link", { name }), { button: 0 });
}

const EMPTY = { [CONVERSATION_A]: {}, [CONVERSATION_B]: {} };

describe("RoutedChat: the first message at home", () => {
  it("replaces the URL with the new conversation and keeps the stream running", async () => {
    const harness = createHarness();
    const { store } = show(harness, "/");
    await screen.findByText("Start the conversation");
    const historyLength = window.history.length;

    await send("Hello");
    await push(harness, runStarted({ conversationId: CREATED_ID }), delta("Hi "));

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${CREATED_ID}`);
    });
    expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: CREATED_ID });
    expect(window.history.length).toBe(historyLength);

    await push(harness, delta("there"));
    await waitFor(() => {
      expect(screen.getByRole("log").textContent).toContain("Hi there");
    });
    expect(harness.run.isAborted).toBe(false);
    expect(harness.run.calls).toEqual([{ runId: TEST_RUN_ID, afterSeq: 0 }]);
    expect(harness.listMessages).not.toHaveBeenCalled();
    expect(harness.getConversation).not.toHaveBeenCalled();
    expect(screen.getByRole("log").textContent).toContain("Hello");
  });

  it("keeps the composer and what was typed while the conversation was created", async () => {
    const harness = createHarness();
    let release: () => void = () => undefined;
    harness.createConversation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => {
            harness.server.set(CREATED_ID, { activeRunId: null, messages: [] });
            resolve(conversationDto({ id: CREATED_ID }));
          };
        }),
    );
    const { store } = show(harness, "/");
    await screen.findByText("Start the conversation");
    const keyBefore = store.getSnapshot().navigationId;
    const composer = box();

    await send("Hello");
    fireEvent.change(box(), { target: { value: "and one more thing" } });
    await act(async () => {
      release();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${CREATED_ID}`);
    });
    expect(store.getSnapshot().navigationId).toBe(keyBefore);
    expect(box()).toBe(composer);
    expect(box().value).toBe("and one more thing");
  });

  it("does not navigate when the create finishes after the user went elsewhere", async () => {
    const harness = createHarness({ conversations: EMPTY });
    let release: () => void = () => undefined;
    harness.createConversation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => {
            resolve(conversationDto({ id: CREATED_ID }));
          };
        }),
    );
    const { onActivity } = show(harness, "/");
    await screen.findByText("Start the conversation");
    await send("Hello");

    click("open B");
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${CONVERSATION_B}`);
    });
    await act(async () => {
      release();
      await Promise.resolve();
    });

    expect(window.location.pathname).toBe(`/c/${CONVERSATION_B}`);
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(onActivity).not.toHaveBeenCalled();
  });
});

describe("RoutedChat: switching conversations", () => {
  it("aborts the old stream and never cancels the run", async () => {
    const harness = createHarness({
      conversations: { [CONVERSATION_A]: {}, [CONVERSATION_B]: {} },
    });
    show(harness, `/c/${CONVERSATION_A}`);
    await screen.findByText("Start the conversation");
    await send("Question");
    await push(harness, runStarted({ conversationId: CONVERSATION_A }), delta("Partial"));
    await waitFor(() => {
      expect(screen.getByRole("log").textContent).toContain("Partial");
    });

    click("open B");

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${CONVERSATION_B}`);
      expect(harness.run.isAborted).toBe(true);
    });
    await screen.findByText("Start the conversation");
    expect(harness.cancelRun).not.toHaveBeenCalled();
    expect(screen.getByRole("log").textContent).not.toContain("Partial");
  });
});

describe("RoutedChat: opening and reloading", () => {
  const RUNNING = {
    [CONVERSATION_A]: {
      activeRunId: TEST_RUN_ID,
      messages: [
        messageDto({ id: TEST_USER_MESSAGE_ID, conversationId: CONVERSATION_A, text: "Ask" }),
        messageDto({
          id: TEST_ASSISTANT_MESSAGE_ID,
          conversationId: CONVERSATION_A,
          role: "assistant",
          status: "streaming",
          text: "Hel",
        }),
      ],
    },
  };

  it("reattaches to the active run from seq 0 without doubling the text", async () => {
    const harness = createHarness({ conversations: RUNNING });
    show(harness, `/c/${CONVERSATION_A}`);
    await screen.findByRole("button", { name: "Stop" });
    expect(harness.run.calls).toEqual([{ runId: TEST_RUN_ID, afterSeq: 0 }]);

    await push(
      harness,
      runStarted({ conversationId: CONVERSATION_A }),
      delta("Hel", { conversationId: CONVERSATION_A }),
      delta("lo", { conversationId: CONVERSATION_A }),
    );
    await waitFor(() => {
      expect(screen.getByRole("log").textContent).toContain("Hello");
    });
    expect(screen.getByRole("log").textContent).not.toContain("HelHello");

    await push(
      harness,
      assistantMessage("Hello", { conversationId: CONVERSATION_A }),
      runCompleted({ conversationId: CONVERSATION_A }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    });
    expect(screen.getAllByText("Hello")).toHaveLength(1);
  });

  it("restores the messages after a reload", async () => {
    const harness = createHarness({
      conversations: {
        [CONVERSATION_A]: {
          messages: [
            messageDto({ id: TEST_USER_MESSAGE_ID, conversationId: CONVERSATION_A, text: "Saved" }),
          ],
        },
      },
    });
    const first = show(harness, `/c/${CONVERSATION_A}`);
    await screen.findByText("Saved");
    first.unmount();

    show(harness, `/c/${CONVERSATION_A}`);

    await screen.findByText("Saved");
    expect(harness.listMessages).toHaveBeenCalledTimes(2);
  });
});

describe("RoutedChat: addresses that lead nowhere", () => {
  it("shows not-found with a link home for a conversation the server does not know", async () => {
    const harness = createHarness();
    const { store } = show(harness, `/c/${UNKNOWN_ID}`);

    await screen.findByRole("heading", { name: "This conversation no longer exists" });
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    click("Back to the start");

    await screen.findByText("Start the conversation");
    expect(store.getSnapshot().route).toEqual({ kind: "home" });
  });

  it.each(["/c/not-an-id", "/somewhere/else", "/c/conv_ab%63"])(
    "shows not-found for %s without any request",
    (path) => {
      const harness = createHarness();

      show(harness, path);

      expect(
        screen.getByRole("heading", { name: "This conversation no longer exists" }),
      ).toBeDefined();
      expect(harness.totalApiCalls()).toBe(0);
      expect(harness.streamRunEvents).not.toHaveBeenCalled();
    },
  );
});

describe("RoutedChat: back and forward", () => {
  it("switches conversations on popstate and clears the draft", async () => {
    const harness = createHarness({ conversations: EMPTY });
    const { store } = show(harness, `/c/${CONVERSATION_A}`);
    await screen.findByText("Start the conversation");
    click("open B");
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${CONVERSATION_B}`);
    });
    await screen.findByText("Start the conversation");
    const idBefore = store.getSnapshot().navigationId;
    fireEvent.change(box(), { target: { value: "unsent thought" } });

    act(() => {
      window.history.back();
    });

    await waitFor(() => {
      expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: CONVERSATION_A });
    });
    expect(store.getSnapshot().navigationId).toBeGreaterThan(idBefore);
    expect(box().value).toBe("");
    expect(harness.getConversation).toHaveBeenLastCalledWith(CONVERSATION_A, expect.anything());
  });

  it("clears the draft when a person opens another conversation", async () => {
    const harness = createHarness({ conversations: EMPTY });
    show(harness, `/c/${CONVERSATION_A}`);
    await screen.findByText("Start the conversation");
    fireEvent.change(box(), { target: { value: "unsent thought" } });

    click("open B");

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${CONVERSATION_B}`);
    });
    expect(box().value).toBe("");
  });
});

describe("RoutedChat: activity for the list", () => {
  it("does not report activity when a conversation is only opened", async () => {
    const harness = createHarness({ conversations: EMPTY });
    const { onActivity } = show(harness, `/c/${CONVERSATION_A}`);
    await screen.findByText("Start the conversation");

    expect(onActivity).not.toHaveBeenCalled();
  });

  it("reports an accepted send and every run that ends", async () => {
    const harness = createHarness({ conversations: EMPTY });
    const { onActivity } = show(harness, `/c/${CONVERSATION_A}`);
    await screen.findByText("Start the conversation");

    await send("Hello");
    expect(onActivity).toHaveBeenCalledTimes(1);

    await push(
      harness,
      runStarted({ conversationId: CONVERSATION_A }),
      assistantMessage("Done", { conversationId: CONVERSATION_A }),
      runCompleted({ conversationId: CONVERSATION_A }),
    );
    await waitFor(() => {
      expect(onActivity).toHaveBeenCalledTimes(2);
    });
  });

  it("reports the creation of a conversation at home", async () => {
    const harness = createHarness();
    const { onActivity } = show(harness, "/");
    await screen.findByText("Start the conversation");

    await send("Hello");

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/c/${CREATED_ID}`);
    });
    // The creation and the accepted message each refresh the list.
    expect(onActivity).toHaveBeenCalledTimes(2);
  });
});

describe("RoutedChat: focus request from the sidebar", () => {
  it("moves the focus into the composer even when nothing navigates", async () => {
    const harness = createHarness();
    show(harness, "/");
    await screen.findByText("Start the conversation");
    expect(document.activeElement).not.toBe(box());

    fireEvent.click(screen.getByRole("button", { name: "focus the composer" }));

    expect(document.activeElement).toBe(box());
    // The request was served: asking again works.
    screen.getByRole("button", { name: "focus the composer" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "focus the composer" }));
    expect(document.activeElement).toBe(box());
  });
});
