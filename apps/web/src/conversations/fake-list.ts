import { vi } from "vitest";
import { conversationDto } from "../testing/chat-fixtures.js";
import type { ToastController } from "../toast/toast-types.js";
import type { UseConversationListResult } from "./list-types.js";

export const CONVERSATION_A = conversationDto({ id: "conv_AAAAAAAAAAAA", title: "Alpha plans" });
export const CONVERSATION_B = conversationDto({ id: "conv_BBBBBBBBBBBB", title: "Beta notes" });
export const CONVERSATION_C = conversationDto({ id: "conv_CCCCCCCCCCCC", title: "Gamma ideas" });

/** A ready list whose actions are spies that succeed. */
export function fakeList(overrides: Partial<UseConversationListResult> = {}) {
  const list: UseConversationListResult = {
    status: "ready",
    items: [CONVERSATION_A, CONVERSATION_B, CONVERSATION_C],
    hasMore: false,
    isLoadingMore: false,
    loadMoreFailed: false,
    refresh: vi.fn(),
    retry: vi.fn(),
    loadMore: vi.fn(),
    rename: vi.fn(() => Promise.resolve({ ok: true as const })),
    archive: vi.fn(() => Promise.resolve({ ok: true as const })),
    restore: vi.fn(() => Promise.resolve({ ok: true as const })),
    ...overrides,
  };
  return list;
}

export function fakeToasts() {
  let nextId = 1;
  const show = vi.fn<ToastController["show"]>(() => nextId++);
  const controller: ToastController = { show };
  return { show, controller };
}
