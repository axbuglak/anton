import type { ApiClient } from "@anton/api-client";
import type { MemoryRecordDto, MemorySearchResponse } from "@anton/shared";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeDom, UI_DOM_POLICY } from "../testing/assert-safe-dom.js";
import {
  apiError,
  deferred,
  HOSTILE_TEXT,
  hitDto,
  memoryDto,
  renderWithApi,
} from "./memory-fixtures.js";
import { NO_VAULT_MESSAGE } from "./memory-errors.js";
import { MemoryAnnouncer } from "./announcer.js";
import { SearchPanel } from "./SearchPanel.js";
import { SEARCH_DEBOUNCE_MS } from "./use-memory-search.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const emptyPage = () => Promise.resolve({ items: [], nextCursor: null });

function api(overrides: Partial<ApiClient> = {}): Partial<ApiClient> {
  return {
    listMemoryRecords: emptyPage,
    searchMemory: () => Promise.resolve({ hits: [] }),
    ...overrides,
  };
}

const box = (): HTMLInputElement => screen.getByRole<HTMLInputElement>("searchbox");

async function typeQuery(text: string): Promise<void> {
  fireEvent.change(box(), { target: { value: text } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
  });
}

describe("SearchPanel", () => {
  it("is labelled, has a maximum length and starts idle without a request", () => {
    const searchMemory = vi.fn<ApiClient["searchMemory"]>();
    renderWithApi(<SearchPanel />, api({ searchMemory }));

    expect(screen.getByLabelText("Search notes and memories")).toBe(box());
    expect(box().maxLength).toBe(500);
    expect(screen.getByText(/Type to search/)).toBeTruthy();
    expect(searchMemory).not.toHaveBeenCalled();
  });

  it("waits for the debounce, then shows loading and results with path, snippet and trust label", async () => {
    const pending = deferred<MemorySearchResponse>();
    const searchMemory = vi.fn<ApiClient["searchMemory"]>(() => pending.promise);
    renderWithApi(<SearchPanel />, api({ searchMemory }));

    fireEvent.change(box(), { target: { value: "goals" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS - 1);
    });
    expect(searchMemory).not.toHaveBeenCalled();
    expect(screen.getByText("Searching…")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(searchMemory).toHaveBeenCalledTimes(1);
    expect(searchMemory.mock.calls[0]?.[0]).toBe("goals");

    await act(async () => {
      pending.resolve({ hits: [hitDto()] });
      await Promise.resolve();
    });
    expect(screen.getByText(/Projects\/Plan\.md/)).toBeTruthy();
    expect(screen.getByText("the goals are small")).toBeTruthy();
    expect(screen.getByText(/Untrusted text, shown as plain text/)).toBeTruthy();
    expect(screen.getByText(/Plan > Goals/)).toBeTruthy();
  });

  it("keeps the previous results (dimmed) while a new query loads, and announces once", async () => {
    const slow = deferred<MemorySearchResponse>();
    const searchMemory = vi
      .fn<ApiClient["searchMemory"]>()
      .mockResolvedValueOnce({ hits: [hitDto({ snippet: "first answer" })] })
      .mockImplementationOnce(() => slow.promise);
    renderWithApi(
      <MemoryAnnouncer>
        <SearchPanel />
      </MemoryAnnouncer>,
      api({ searchMemory }),
    );
    await typeQuery("one");
    expect(screen.getByRole("status").textContent).toBe("1 results found");

    await typeQuery("two");
    expect(screen.getByText("first answer")).toBeTruthy();
    expect(screen.getByText("Searching…")).toBeTruthy();
    expect(document.querySelector(".memory__stale")).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("1 results found");
    slow.resolve({ hits: [] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("status").textContent).toBe("No results");
  });

  it("shows empty states for notes and memories", async () => {
    renderWithApi(<SearchPanel />, api());
    await typeQuery("nothing");

    expect(screen.getByText("No notes matched.")).toBeTruthy();
    expect(screen.getByText("No memories matched.")).toBeTruthy();
  });

  it("filters confirmed memories on the client and says when only the newest were searched", async () => {
    const items: MemoryRecordDto[] = [
      memoryDto({ id: "mem_1", content: "Tea with milk", reviewStatus: "confirmed" }),
      memoryDto({ id: "mem_2", content: "Coffee black", reviewStatus: "confirmed" }),
    ];
    const listMemoryRecords = vi.fn<ApiClient["listMemoryRecords"]>(() =>
      Promise.resolve({ items, nextCursor: "next" }),
    );
    renderWithApi(<SearchPanel />, api({ listMemoryRecords }));
    await typeQuery("TEA milk");

    expect(listMemoryRecords.mock.calls[0]?.[0]).toMatchObject({ status: "confirmed" });
    expect(screen.getByText("Tea with milk")).toBeTruthy();
    expect(screen.queryByText("Coffee black")).toBeNull();
    expect(screen.getByText(/Only the newest confirmed memories were searched/)).toBeTruthy();
  });

  it("shows a fixed error text for a failed search, never the server text", async () => {
    renderWithApi(
      <SearchPanel />,
      api({ searchMemory: () => Promise.reject(apiError("memory_unavailable", 503)) }),
    );
    await typeQuery("x1");

    expect(screen.getByRole("alert").textContent).toBe("Notes search is not available right now.");
  });

  it("explains that no vault is configured for memory_disabled", async () => {
    renderWithApi(
      <SearchPanel />,
      api({ searchMemory: () => Promise.reject(apiError("memory_disabled", 503)) }),
    );
    await typeQuery("x1");

    expect(screen.getByRole("alert").textContent).toBe(NO_VAULT_MESSAGE);
    expect(NO_VAULT_MESSAGE).toMatch(/No vault is configured/);
  });

  it("returns to idle when the query is cleared or only invisible characters", async () => {
    renderWithApi(<SearchPanel />, api());
    await typeQuery("abc");
    expect(screen.getByText("No notes matched.")).toBeTruthy();

    await typeQuery("\u200B  ");
    expect(screen.getByText(/Type to search/)).toBeTruthy();
  });

  it("never lets an older slow response overwrite a newer one, and aborts the older request", async () => {
    const slow = deferred<MemorySearchResponse>();
    const signals: AbortSignal[] = [];
    const searchMemory = vi.fn<ApiClient["searchMemory"]>((query, options) => {
      if (options?.signal !== undefined) signals.push(options.signal);
      return query === "old"
        ? slow.promise
        : Promise.resolve({ hits: [hitDto({ snippet: "fresh answer" })] });
    });
    renderWithApi(<SearchPanel />, api({ searchMemory }));

    await typeQuery("old");
    await typeQuery("new");
    expect(screen.getByText("fresh answer")).toBeTruthy();
    expect(signals[0]?.aborted).toBe(true);

    await act(async () => {
      slow.resolve({ hits: [hitDto({ snippet: "stale answer" })] });
      await Promise.resolve();
    });
    expect(screen.queryByText("stale answer")).toBeNull();
    expect(screen.getByText("fresh answer")).toBeTruthy();
  });

  it("aborts the request when it unmounts", async () => {
    let signal: AbortSignal | undefined;
    const searchMemory = vi.fn<ApiClient["searchMemory"]>((_query, options) => {
      signal = options?.signal;
      return new Promise<MemorySearchResponse>(() => undefined);
    });
    const view = renderWithApi(<SearchPanel />, api({ searchMemory }));
    await typeQuery("abc");

    view.unmount();
    expect(signal?.aborted).toBe(true);
  });

  describe("untrusted text is inert", () => {
    it("renders hostile snippets, titles, paths, headings and memory text as plain text", async () => {
      const longLine = "x".repeat(100_000);
      renderWithApi(
        <SearchPanel />,
        api({
          searchMemory: () =>
            Promise.resolve({
              hits: [
                hitDto({
                  chunkId: "chk_h",
                  title: HOSTILE_TEXT,
                  path: `${HOSTILE_TEXT}.md`,
                  headingPath: HOSTILE_TEXT,
                  snippet: HOSTILE_TEXT,
                }),
                hitDto({ chunkId: "chk_l", snippet: longLine }),
              ],
            }),
          listMemoryRecords: () =>
            Promise.resolve({
              items: [
                memoryDto({
                  id: "mem_h",
                  content: `${HOSTILE_TEXT} hostile`,
                  reviewStatus: "confirmed",
                }),
              ],
              nextCursor: null,
            }),
        }),
      );
      await typeQuery("hostile");

      // The result lists only use paragraphs, spans and list items: the strict policy applies.
      const lists = document.querySelectorAll(".memory-list");
      expect(lists.length).toBe(2);
      lists.forEach((list) => {
        assertSafeDom(list, UI_DOM_POLICY);
      });
      expect(document.querySelector("img, script, iframe, svg, object")).toBeNull();
      expect(document.querySelector("a")).toBeNull();
      expect(document.querySelector('[href^="javascript"]')).toBeNull();
      // The markup is visible as text, not interpreted.
      expect(document.body.textContent).toContain("<img src=x");
      expect(document.body.textContent).toContain("[[Secret Note]]");
      expect(document.body.textContent).toContain("javascript:alert(1)");
      // Bidi and zero-width characters are neutralized.
      expect(document.body.textContent).not.toMatch(/[\u202E\u200B]/);
      // A 100k line is bounded and wrapped by CSS class.
      const long = screen.getAllByText(/^x+…$/)[0];
      expect(long?.textContent.length).toBeLessThan(1100);
      expect(long?.classList.contains("wrap")).toBe(true);
    });
  });
});
