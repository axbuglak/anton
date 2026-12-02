import { ApiError, NetworkError } from "@anton/api-client";
import type { ApiClient } from "@anton/api-client";
import type { ConversationDto, Page } from "@anton/shared";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { conversationDto } from "../testing/chat-fixtures.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { LIST_PAGE_SIZE } from "./list-types.js";
import { LIST_ACTION_MESSAGES, useConversationList } from "./use-conversation-list.js";

const MICROTASK_ROUNDS = 20;

/** Lets pending promise chains finish inside act, so React state is flushed. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let round = 0; round < MICROTASK_ROUNDS; round += 1) await Promise.resolve();
  });
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Higher `rank` sorts first (newer `updatedAt`). */
function item(id: string, rank: number, title = id): ConversationDto {
  const updatedAt = `2026-01-01T00:00:${String(rank).padStart(2, "0")}.000Z`;
  return conversationDto({ id, title, updatedAt });
}

function page(items: readonly ConversationDto[], nextCursor: string | null = null) {
  return { items, nextCursor } satisfies Page<ConversationDto>;
}

function apiError(code: ConstructorParameters<typeof ApiError>[0]["code"], status: number) {
  return new ApiError({ code, status, requestId: "req_1" });
}

const A = item("conv_A", 50);
const B = item("conv_B", 40);
const C = item("conv_C", 30);
const D = item("conv_D", 20);

/** A function reply is created when the call happens, so a rejection is never left unhandled. */
type Reply = Promise<Page<ConversationDto>> | (() => Promise<Page<ConversationDto>>);

function failing(error: Error): Reply {
  return () => Promise.reject(error);
}

interface SetupOptions {
  readonly strict?: boolean;
  readonly pageSize?: number;
  /** Replies for the first `listConversations` calls. Later calls reply with an empty page. */
  readonly lists?: readonly Reply[];
}

function setup(setupOptions: SetupOptions = {}) {
  const queuedLists = [...(setupOptions.lists ?? [Promise.resolve(page([A, B, C]))])];
  const listConversations = vi.fn<ApiClient["listConversations"]>(() => {
    const reply = queuedLists.shift() ?? Promise.resolve(page([]));
    return typeof reply === "function" ? reply() : reply;
  });
  const updateConversation = vi.fn<ApiClient["updateConversation"]>(() => {
    throw new Error("Unexpected updateConversation in this test");
  });
  const api = createFakeApiClient(undefined, { listConversations, updateConversation });
  const wrapper = ({ children }: { readonly children: ReactNode }) => (
    <ApiProvider client={api}>{children}</ApiProvider>
  );
  const rendered = renderHook(
    () =>
      useConversationList(
        setupOptions.pageSize === undefined ? {} : { pageSize: setupOptions.pageSize },
      ),
    // The option, not a <StrictMode> in the wrapper: only it makes React run effects twice here.
    { wrapper, reactStrictMode: setupOptions.strict === true },
  );
  return { ...rendered, listConversations, updateConversation };
}

type Harness = ReturnType<typeof setup>;

function ids(harness: Harness): string[] {
  return harness.result.current.items.map((entry) => entry.id);
}

function titles(harness: Harness): string[] {
  return harness.result.current.items.map((entry) => entry.title);
}

function callSignal(mock: { readonly mock: { readonly calls: readonly unknown[][] } }, index = -1) {
  const call = mock.mock.calls.at(index);
  const options = call?.at(-1) as { readonly signal?: AbortSignal } | undefined;
  return options?.signal;
}

let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  consoleError.mockRestore();
});

describe("first load", () => {
  it("is loading, then ready with the first page", async () => {
    const first = deferred<Page<ConversationDto>>();
    const harness = setup({ lists: [first.promise] });
    expect(harness.result.current.status).toBe("loading");
    expect(harness.result.current.items).toEqual([]);

    first.resolve(page([A, B], "cur_1"));
    await settle();

    expect(harness.result.current.status).toBe("ready");
    expect(ids(harness)).toEqual(["conv_A", "conv_B"]);
    expect(harness.result.current.hasMore).toBe(true);
    expect(harness.listConversations).toHaveBeenCalledExactlyOnceWith({
      limit: LIST_PAGE_SIZE,
      signal: expect.any(AbortSignal) as AbortSignal,
    });
  });

  it("passes a custom page size", async () => {
    const harness = setup({ pageSize: 5 });
    await settle();
    expect(harness.listConversations.mock.calls[0]?.[0]?.limit).toBe(5);
  });

  it("shows an empty list as ready without more pages", async () => {
    const harness = setup({ lists: [Promise.resolve(page([]))] });
    await settle();
    expect(harness.result.current.status).toBe("ready");
    expect(harness.result.current.items).toEqual([]);
    expect(harness.result.current.hasMore).toBe(false);
  });

  it("fails, then loads after retry", async () => {
    const harness = setup({
      lists: [failing(new NetworkError()), Promise.resolve(page([A]))],
    });
    await settle();
    expect(harness.result.current.status).toBe("error");

    act(() => {
      harness.result.current.retry();
    });
    expect(harness.result.current.status).toBe("loading");
    await settle();

    expect(harness.result.current.status).toBe("ready");
    expect(ids(harness)).toEqual(["conv_A"]);
    expect(harness.listConversations).toHaveBeenCalledTimes(2);
  });
});

describe("loadMore", () => {
  it("continues from the cursor and appends", async () => {
    const harness = setup({
      lists: [Promise.resolve(page([A, B], "cur_1")), Promise.resolve(page([C, D]))],
    });
    await settle();

    act(() => {
      harness.result.current.loadMore();
    });
    expect(harness.result.current.isLoadingMore).toBe(true);
    await settle();

    expect(harness.listConversations.mock.calls[1]?.[0]).toMatchObject({ cursor: "cur_1" });
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C", "conv_D"]);
    expect(harness.result.current.hasMore).toBe(false);
    expect(harness.result.current.isLoadingMore).toBe(false);
  });

  it("sends one request for repeated calls while one is pending", async () => {
    const more = deferred<Page<ConversationDto>>();
    const harness = setup({ lists: [Promise.resolve(page([A], "cur_1")), more.promise] });
    await settle();

    act(() => {
      harness.result.current.loadMore();
      harness.result.current.loadMore();
    });

    expect(harness.listConversations).toHaveBeenCalledTimes(2);
    more.resolve(page([B]));
    await settle();
  });

  it("does nothing when no page follows", async () => {
    const harness = setup();
    await settle();
    act(() => {
      harness.result.current.loadMore();
    });
    expect(harness.listConversations).toHaveBeenCalledTimes(1);
  });

  it("keeps the items when a page fails and loads it on the next call", async () => {
    const harness = setup({
      lists: [
        Promise.resolve(page([A, B], "cur_1")),
        failing(new NetworkError()),
        Promise.resolve(page([C])),
      ],
    });
    await settle();

    act(() => {
      harness.result.current.loadMore();
    });
    await settle();
    expect(harness.result.current.loadMoreFailed).toBe(true);
    expect(harness.result.current.status).toBe("ready");
    expect(ids(harness)).toEqual(["conv_A", "conv_B"]);
    expect(harness.result.current.hasMore).toBe(true);

    act(() => {
      harness.result.current.loadMore();
    });
    expect(harness.result.current.loadMoreFailed).toBe(false);
    await settle();
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(harness.listConversations.mock.calls[2]?.[0]).toMatchObject({ cursor: "cur_1" });
  });
});

describe("refresh", () => {
  it("keeps the older pages already loaded", async () => {
    const harness = setup({
      lists: [
        Promise.resolve(page([A, B], "cur_1")),
        Promise.resolve(page([C], null)),
        Promise.resolve(page([item("conv_N", 60), A], "cur_page")),
      ],
    });
    await settle();
    act(() => {
      harness.result.current.loadMore();
    });
    await settle();

    act(() => {
      harness.result.current.refresh();
    });
    await settle();

    // The refreshed first page covers N and A: B and C stay from the older pages.
    expect(ids(harness)).toEqual(["conv_N", "conv_A", "conv_B", "conv_C"]);
  });

  it("queues refreshes behind one in flight as a single request", async () => {
    const second = deferred<Page<ConversationDto>>();
    const third = deferred<Page<ConversationDto>>();
    const harness = setup({
      lists: [Promise.resolve(page([A])), second.promise, third.promise],
    });
    await settle();

    act(() => {
      harness.result.current.refresh();
      harness.result.current.refresh();
      harness.result.current.refresh();
    });
    expect(harness.listConversations).toHaveBeenCalledTimes(2);

    second.resolve(page([A, B]));
    await settle();
    expect(harness.listConversations).toHaveBeenCalledTimes(3);

    third.resolve(page([A, B, C]));
    await settle();
    expect(harness.listConversations).toHaveBeenCalledTimes(3);
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
  });

  it("drops a page that was requested before a change and fetches a fresh one", async () => {
    const stale = deferred<Page<ConversationDto>>();
    const fresh = deferred<Page<ConversationDto>>();
    const harness = setup({
      lists: [Promise.resolve(page([A, B, C])), stale.promise, fresh.promise],
    });
    await settle();
    harness.updateConversation.mockResolvedValueOnce({
      ...B,
      archivedAt: "2026-01-02T00:00:00.000Z",
    });

    act(() => {
      harness.result.current.refresh();
    });
    await act(async () => {
      await harness.result.current.archive("conv_B");
    });
    expect(ids(harness)).toEqual(["conv_A", "conv_C"]);

    // The old page still lists B: it must not bring B back.
    stale.resolve(page([A, B, C]));
    await settle();
    expect(ids(harness)).toEqual(["conv_A", "conv_C"]);
    expect(harness.listConversations).toHaveBeenCalledTimes(3);

    fresh.resolve(page([A, C]));
    await settle();
    expect(ids(harness)).toEqual(["conv_A", "conv_C"]);
  });

  it("keeps the items and stays ready when a background refresh fails", async () => {
    const harness = setup({
      lists: [Promise.resolve(page([A, B])), failing(new NetworkError())],
    });
    await settle();

    act(() => {
      harness.result.current.refresh();
    });
    await settle();

    expect(harness.result.current.status).toBe("ready");
    expect(ids(harness)).toEqual(["conv_A", "conv_B"]);
  });

  it("drops a page that continues from a cursor a refresh replaced", async () => {
    const more = deferred<Page<ConversationDto>>();
    const harness = setup({
      lists: [
        Promise.resolve(page([A, B], "cur_1")),
        more.promise,
        // The page covers everything loaded, so no tail is kept and the cursor changes.
        Promise.resolve(page([A, B], "cur_other")),
      ],
    });
    await settle();
    act(() => {
      harness.result.current.loadMore();
    });
    act(() => {
      harness.result.current.refresh();
    });
    await settle();
    expect(ids(harness)).toEqual(["conv_A", "conv_B"]);

    more.resolve(page([C]));
    await settle();
    expect(ids(harness)).toEqual(["conv_A", "conv_B"]);
    expect(harness.result.current.isLoadingMore).toBe(false);
    expect(harness.result.current.hasMore).toBe(true);
  });
});

describe("rename", () => {
  it("shows the title at once, then the server's conversation, without reordering", async () => {
    const patch = deferred<ConversationDto>();
    const harness = setup();
    await settle();
    harness.updateConversation.mockReturnValueOnce(patch.promise);

    let result: unknown;
    act(() => {
      void harness.result.current.rename("conv_B", "  Mine  ").then((value) => {
        result = value;
      });
    });
    expect(titles(harness)).toEqual(["conv_A", "Mine", "conv_C"]);
    expect(harness.updateConversation.mock.calls[0]?.slice(0, 2)).toEqual([
      "conv_B",
      { title: "Mine" },
    ]);

    patch.resolve({ ...B, title: "Mine", updatedAt: "2030-01-01T00:00:00.000Z" });
    await settle();

    expect(result).toEqual({ ok: true });
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(titles(harness)).toEqual(["conv_A", "Mine", "conv_C"]);
  });

  it("returns to the old title with a fixed message when it fails", async () => {
    const harness = setup();
    await settle();
    harness.updateConversation.mockRejectedValueOnce(apiError("internal_error", 500));

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.rename("conv_B", "Mine");
    });

    expect(result).toEqual({ ok: false, message: "Something went wrong on the server." });
    expect(titles(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
  });

  it("maps a network failure to the fixed network text", async () => {
    const harness = setup();
    await settle();
    harness.updateConversation.mockRejectedValueOnce(new NetworkError());

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.rename("conv_B", "Mine");
    });

    expect(result).toEqual({
      ok: false,
      message: "Anton could not be reached. Check your connection and try again.",
    });
  });

  it("keeps the new title over a refresh that arrives before the answer", async () => {
    const patch = deferred<ConversationDto>();
    const harness = setup({
      lists: [Promise.resolve(page([A, B, C])), Promise.resolve(page([A, B, C]))],
    });
    await settle();
    harness.updateConversation.mockReturnValueOnce(patch.promise);

    act(() => {
      void harness.result.current.rename("conv_B", "Mine");
    });
    act(() => {
      harness.result.current.refresh();
    });
    await settle();
    expect(harness.listConversations).toHaveBeenCalledTimes(2);
    expect(titles(harness)).toEqual(["conv_A", "Mine", "conv_C"]);

    patch.resolve({ ...B, title: "Mine" });
    await settle();
    expect(titles(harness)).toEqual(["conv_A", "Mine", "conv_C"]);
  });

  it("does nothing when the title did not change", async () => {
    const harness = setup();
    await settle();

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.rename("conv_B", "  conv_B ");
    });

    expect(result).toEqual({ ok: true });
    expect(harness.updateConversation).not.toHaveBeenCalled();
  });

  it("refuses an empty title without a request", async () => {
    const harness = setup();
    await settle();

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.rename("conv_B", "   ");
    });

    expect(result).toEqual({ ok: false, message: LIST_ACTION_MESSAGES.emptyTitle });
    expect(harness.updateConversation).not.toHaveBeenCalled();
  });

  it("refuses a title that is too long without a request", async () => {
    const harness = setup();
    await settle();

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.rename("conv_B", "x".repeat(201));
    });

    expect(result).toEqual({ ok: false, message: LIST_ACTION_MESSAGES.titleTooLong });
    expect(harness.updateConversation).not.toHaveBeenCalled();
  });

  it("removes a conversation the server no longer has", async () => {
    const harness = setup({
      lists: [Promise.resolve(page([A, B, C])), Promise.resolve(page([A, C]))],
    });
    await settle();
    harness.updateConversation.mockRejectedValueOnce(apiError("conversation_not_found", 404));

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.rename("conv_B", "Mine");
    });
    await settle();

    expect(result).toEqual({ ok: false, message: "This conversation no longer exists." });
    expect(ids(harness)).toEqual(["conv_A", "conv_C"]);
  });

  it("refuses a second change to the same conversation while one is pending", async () => {
    const patch = deferred<ConversationDto>();
    const harness = setup();
    await settle();
    harness.updateConversation.mockReturnValueOnce(patch.promise);

    act(() => {
      void harness.result.current.rename("conv_B", "One");
    });
    let second: unknown;
    await act(async () => {
      second = await harness.result.current.rename("conv_B", "Two");
    });

    expect(second).toEqual({ ok: false, message: LIST_ACTION_MESSAGES.busy });
    expect(harness.updateConversation).toHaveBeenCalledTimes(1);
    patch.resolve({ ...B, title: "One" });
    await settle();
  });
});

describe("archive", () => {
  it("removes the item after the server confirms", async () => {
    const patch = deferred<ConversationDto>();
    const harness = setup();
    await settle();
    harness.updateConversation.mockReturnValueOnce(patch.promise);

    let result: unknown;
    act(() => {
      void harness.result.current.archive("conv_B").then((value) => {
        result = value;
      });
    });
    // Pessimistic: the item stays until the server answers.
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(harness.updateConversation.mock.calls[0]?.slice(0, 2)).toEqual([
      "conv_B",
      { archived: true },
    ]);

    patch.resolve({ ...B, archivedAt: "2026-01-02T00:00:00.000Z" });
    await settle();

    expect(result).toEqual({ ok: true });
    expect(ids(harness)).toEqual(["conv_A", "conv_C"]);
  });

  it("archives a conversation with an active run like any other", async () => {
    const running = item("conv_R", 45);
    const harness = setup({
      lists: [Promise.resolve(page([{ ...running, activeRunId: "run_1" }, B]))],
    });
    await settle();
    expect(harness.result.current.items[0]?.activeRunId).toBe("run_1");
    harness.updateConversation.mockResolvedValueOnce({
      ...running,
      archivedAt: "2026-01-02T00:00:00.000Z",
    });

    await act(async () => {
      await harness.result.current.archive("conv_R");
    });

    expect(ids(harness)).toEqual(["conv_B"]);
  });

  it("keeps the item and gives a fixed message when it fails", async () => {
    const harness = setup();
    await settle();
    harness.updateConversation.mockRejectedValueOnce(new NetworkError());

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.archive("conv_B");
    });

    expect(result).toEqual({
      ok: false,
      message: "Anton could not be reached. Check your connection and try again.",
    });
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
  });

  it("treats a missing conversation as archived: removes it and refreshes", async () => {
    const harness = setup({
      lists: [Promise.resolve(page([A, B, C])), Promise.resolve(page([A, C]))],
    });
    await settle();
    harness.updateConversation.mockRejectedValueOnce(apiError("conversation_not_found", 404));

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.archive("conv_B");
    });
    await settle();

    expect(result).toEqual({ ok: true });
    expect(ids(harness)).toEqual(["conv_A", "conv_C"]);
    expect(harness.listConversations).toHaveBeenCalledTimes(2);
  });

  it("sends one request when archive is called twice quickly", async () => {
    const patch = deferred<ConversationDto>();
    const harness = setup();
    await settle();
    harness.updateConversation.mockReturnValueOnce(patch.promise);

    let first: unknown;
    let second: unknown;
    act(() => {
      void harness.result.current.archive("conv_B").then((value) => {
        first = value;
      });
      void harness.result.current.archive("conv_B").then((value) => {
        second = value;
      });
    });
    patch.resolve({ ...B, archivedAt: "2026-01-02T00:00:00.000Z" });
    await settle();

    expect(harness.updateConversation).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: false, message: LIST_ACTION_MESSAGES.busy });
  });

  it("allows archiving two different conversations at once", async () => {
    const harness = setup();
    await settle();
    harness.updateConversation.mockImplementation((id) => Promise.resolve(item(id, 1)));

    await act(async () => {
      await Promise.all([
        harness.result.current.archive("conv_A"),
        harness.result.current.archive("conv_B"),
      ]);
    });

    expect(ids(harness)).toEqual(["conv_C"]);
  });
});

describe("restore", () => {
  it("puts the conversation back at its sorted place and refreshes once", async () => {
    const harness = setup({
      lists: [Promise.resolve(page([A, C])), Promise.resolve(page([A, B, C]))],
    });
    await settle();
    harness.updateConversation.mockResolvedValueOnce(B);

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.restore("conv_B");
    });

    expect(result).toEqual({ ok: true });
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(harness.updateConversation.mock.calls[0]?.slice(0, 2)).toEqual([
      "conv_B",
      { archived: false },
    ]);
    await settle();
    expect(harness.listConversations).toHaveBeenCalledTimes(2);
  });

  it("does not insert past the loaded range while more pages exist, but refreshes", async () => {
    const harness = setup({
      lists: [Promise.resolve(page([A, B], "cur_1")), Promise.resolve(page([A, B], "cur_1"))],
    });
    await settle();
    harness.updateConversation.mockResolvedValueOnce(D);

    await act(async () => {
      await harness.result.current.restore("conv_D");
    });
    await settle();

    expect(ids(harness)).toEqual(["conv_A", "conv_B"]);
    expect(harness.listConversations).toHaveBeenCalledTimes(2);
  });

  it("undoes an archive after a refresh already dropped the conversation", async () => {
    const harness = setup({
      lists: [
        Promise.resolve(page([A, B, C])),
        Promise.resolve(page([A, C])),
        Promise.resolve(page([A, B, C])),
      ],
    });
    await settle();
    harness.updateConversation.mockResolvedValueOnce({
      ...B,
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    await act(async () => {
      await harness.result.current.archive("conv_B");
    });
    act(() => {
      harness.result.current.refresh();
    });
    await settle();
    expect(ids(harness)).toEqual(["conv_A", "conv_C"]);

    harness.updateConversation.mockResolvedValueOnce(B);
    let result: unknown;
    await act(async () => {
      result = await harness.result.current.restore("conv_B");
    });
    await settle();

    expect(result).toEqual({ ok: true });
    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
  });

  it("gives a fixed message when it fails", async () => {
    const harness = setup();
    await settle();
    harness.updateConversation.mockRejectedValueOnce(apiError("conversation_not_found", 404));

    let result: unknown;
    await act(async () => {
      result = await harness.result.current.restore("conv_X");
    });

    expect(result).toEqual({ ok: false, message: "This conversation no longer exists." });
  });
});

describe("unmount", () => {
  it("aborts every request in flight and does not touch state afterwards", async () => {
    const refreshing = deferred<Page<ConversationDto>>();
    const loadingMore = deferred<Page<ConversationDto>>();
    const patch = deferred<ConversationDto>();
    const harness = setup({
      lists: [Promise.resolve(page([A, B], "cur_1")), loadingMore.promise, refreshing.promise],
    });
    await settle();
    harness.updateConversation.mockReturnValueOnce(patch.promise);

    let archiveResult: unknown;
    act(() => {
      harness.result.current.loadMore();
      harness.result.current.refresh();
      void harness.result.current.archive("conv_A").then((value) => {
        archiveResult = value;
      });
    });
    // The refresh waits behind nothing: load-more and refresh are separate requests.
    expect(harness.listConversations).toHaveBeenCalledTimes(3);

    harness.unmount();
    expect(callSignal(harness.listConversations, 1)?.aborted).toBe(true);
    expect(callSignal(harness.listConversations, 2)?.aborted).toBe(true);
    expect(callSignal(harness.updateConversation)?.aborted).toBe(true);

    loadingMore.resolve(page([C]));
    refreshing.resolve(page([A]));
    patch.resolve({ ...A, archivedAt: "2026-01-02T00:00:00.000Z" });
    await act(async () => {
      for (let round = 0; round < MICROTASK_ROUNDS; round += 1) await Promise.resolve();
    });

    expect(archiveResult).toMatchObject({ ok: false });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("does not report an aborted first load as an error", async () => {
    const first = deferred<Page<ConversationDto>>();
    const harness = setup({ lists: [first.promise] });
    harness.unmount();
    first.reject(new DOMException("aborted", "AbortError"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe("StrictMode", () => {
  it("settles on one page: the first mount's request is aborted, the second is used", async () => {
    const first = deferred<Page<ConversationDto>>();
    const second = deferred<Page<ConversationDto>>();
    const harness = setup({ strict: true, lists: [first.promise, second.promise] });

    // React runs the mount effect, its cleanup and the effect again: two requests, one abort.
    expect(harness.listConversations).toHaveBeenCalledTimes(2);
    expect(callSignal(harness.listConversations, 0)?.aborted).toBe(true);
    expect(callSignal(harness.listConversations, 1)?.aborted).toBe(false);

    first.resolve(page([D]));
    second.resolve(page([A, B]));
    await settle();

    expect(harness.listConversations).toHaveBeenCalledTimes(2);
    expect(harness.result.current.status).toBe("ready");
    expect(ids(harness)).toEqual(["conv_A", "conv_B"]);
  });

  it("still loads more and refreshes after the doubled mount", async () => {
    const harness = setup({
      strict: true,
      lists: [
        Promise.resolve(page([A], "cur_old")),
        Promise.resolve(page([A, B], "cur_1")),
        Promise.resolve(page([C])),
      ],
    });
    await settle();
    act(() => {
      harness.result.current.loadMore();
    });
    await settle();

    expect(ids(harness)).toEqual(["conv_A", "conv_B", "conv_C"]);
    expect(harness.listConversations.mock.calls[2]?.[0]).toMatchObject({ cursor: "cur_1" });
  });
});
