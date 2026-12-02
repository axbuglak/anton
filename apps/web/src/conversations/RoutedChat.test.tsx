import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatViewProps } from "../chat/ChatView.js";
import { ChatView } from "../chat/ChatView.js";
import { renderWithRouter } from "../testing/render-with-router.js";
import type { RouteStore } from "../routing/route-store.js";
import { RoutedChat } from "./RoutedChat.js";

vi.mock("../chat/ChatView.js", () => ({ ChatView: vi.fn(() => null) }));

const chatViewMock = vi.mocked(ChatView);
const ID = "conv_AAA111";

function lastProps(): ChatViewProps {
  const props = chatViewMock.mock.lastCall?.[0];
  if (props === undefined) throw new Error("ChatView was not rendered");
  return props;
}

beforeEach(() => {
  chatViewMock.mockClear();
});
afterEach(cleanup);

function showAt(path: string): { store: RouteStore; onActivity: () => void } {
  const onActivity = vi.fn();
  const { store } = renderWithRouter(<RoutedChat onConversationActivity={onActivity} />, { path });
  return { store, onActivity };
}

describe("RoutedChat", () => {
  it("opens no conversation at home", () => {
    showAt("/");

    expect(lastProps().conversationId).toBeNull();
  });

  it("opens the conversation of the route", () => {
    showAt(`/c/${ID}`);

    expect(lastProps().conversationId).toBe(ID);
  });

  it("does not render the chat for an address that is not a route", () => {
    showAt("/c/nonsense");

    expect(chatViewMock).not.toHaveBeenCalled();
  });

  it("replaces home with the created conversation and reports the activity", () => {
    const { store, onActivity } = showAt("/");
    const lengthBefore = window.history.length;

    lastProps().onConversationCreated(ID);

    expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: ID });
    expect(window.history.length).toBe(lengthBefore);
    expect(onActivity).toHaveBeenCalledOnce();
  });

  it("does not take the person back when the create finishes after they left home", () => {
    const { store, onActivity } = showAt("/");
    const staleCallback = lastProps().onConversationCreated;
    act(() => {
      store.navigate({ kind: "conversation", id: "conv_BBB222" });
    });

    staleCallback(ID);

    expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: "conv_BBB222" });
    // The conversation exists on the server anyway, so the list still learns about it.
    expect(onActivity).toHaveBeenCalledOnce();
  });

  it("keys the composer by the navigation, which a replace does not change", () => {
    const { store } = showAt("/");
    const before = lastProps().composerKey;

    lastProps().onConversationCreated(ID);
    expect(lastProps().composerKey).toBe(before);

    act(() => {
      store.navigate({ kind: "conversation", id: "conv_BBB222" });
    });
    expect(lastProps().composerKey).toBeGreaterThan(before ?? 0);
  });
});

describe("RoutedChat without a router", () => {
  it("needs a router", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => render(<RoutedChat onConversationActivity={() => undefined} />)).toThrow(
      "RouterProvider",
    );
    quiet.mockRestore();
  });
});
