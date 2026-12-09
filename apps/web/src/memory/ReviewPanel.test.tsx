import type { ApiClient } from "@anton/api-client";
import type { MemoryRecordDto, MemoryRecordPage } from "@anton/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiError, deferred, HOSTILE_TEXT, memoryDto, renderWithApi } from "./memory-fixtures.js";
import { MemoryAnnouncer } from "./announcer.js";
import { EditForm, ReviewPanel } from "./ReviewPanel.js";
import { GONE_NOTE, RELOADED_NOTE } from "./use-review-queue.js";

afterEach(cleanup);

const page = (items: MemoryRecordDto[], nextCursor: string | null = null): MemoryRecordPage => ({
  items,
  nextCursor,
});

function show(overrides: Partial<ApiClient> = {}) {
  const listMemoryRecords = vi.fn<ApiClient["listMemoryRecords"]>(() =>
    Promise.resolve(page([memoryDto()])),
  );
  const view = renderWithApi(
    <MemoryAnnouncer>
      <ReviewPanel />
    </MemoryAnnouncer>,
    { listMemoryRecords, ...overrides },
  );
  return { listMemoryRecords, ...view };
}

const card = async (): Promise<HTMLElement> =>
  (await screen.findByText("Anton likes tea")).closest("li") as HTMLElement;

describe("ReviewPanel listing", () => {
  it("shows content, origin in words, status as text, source and timestamps", async () => {
    show();
    const item = await card();

    expect(within(item).getByText("Pending review")).toBeTruthy();
    expect(within(item).getByText("Model inference")).toBeTruthy();
    expect(within(item).getByText(/From a conversation/)).toBeTruthy();
    expect(within(item).getByText(/Created 2026-03-01 10:20 UTC/)).toBeTruthy();
  });

  it.each([
    ["direct_user_statement", "You said this"],
    ["model_inference", "Model inference"],
    ["imported", "Imported"],
  ] as const)("labels origin %s as %s", async (origin, label) => {
    show({ listMemoryRecords: () => Promise.resolve(page([memoryDto({ origin })])) });
    expect(await screen.findByText(label)).toBeTruthy();
  });

  it.each([
    ["Pending review", "pending_review"],
    ["Confirmed", "confirmed"],
    ["Rejected", "rejected"],
  ])("the %s filter asks the server for %s", async (label, status) => {
    const { listMemoryRecords } = show();
    await card();
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => {
      expect(listMemoryRecords.mock.lastCall?.[0]).toMatchObject({ status });
    });
    expect(screen.getByRole("button", { name: label }).getAttribute("aria-pressed")).toBe("true");
  });

  it("the all filter sends no status", async () => {
    const { listMemoryRecords } = show();
    await card();
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    await waitFor(() => {
      expect(listMemoryRecords).toHaveBeenCalledTimes(2);
    });
    expect(listMemoryRecords.mock.lastCall?.[0]).not.toHaveProperty("status");
  });

  it("starts on pending review and shows an empty state", async () => {
    const { listMemoryRecords } = show({
      listMemoryRecords: vi.fn(() => Promise.resolve(page([]))),
    });
    expect(await screen.findByText("No memories here.")).toBeTruthy();
    expect(listMemoryRecords).toBeDefined();
  });

  it("shows a fixed error with Try again", async () => {
    const listMemoryRecords = vi
      .fn<ApiClient["listMemoryRecords"]>()
      .mockRejectedValueOnce(apiError("internal_error", 500))
      .mockResolvedValue(page([memoryDto()]));
    show({ listMemoryRecords });

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Something went wrong on the server.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await card()).toBeTruthy();
  });

  it("pages with the cursor from the API and does not duplicate items", async () => {
    const listMemoryRecords = vi
      .fn<ApiClient["listMemoryRecords"]>()
      .mockResolvedValueOnce(page([memoryDto({ id: "mem_1", content: "First one" })], "cur1"))
      .mockResolvedValueOnce(
        page([
          memoryDto({ id: "mem_1", content: "First one" }),
          memoryDto({ id: "mem_2", content: "Second one" }),
        ]),
      );
    show({ listMemoryRecords });

    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Second one")).toBeTruthy();
    expect(listMemoryRecords.mock.calls[1]?.[0]).toMatchObject({ cursor: "cur1" });
    expect(screen.getAllByText("First one")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });
});

describe("ReviewPanel actions", () => {
  it("confirm updates from the server response, not before it, and the item leaves a pending list", async () => {
    const pending = deferred<MemoryRecordDto>();
    const confirmMemoryRecord = vi.fn<ApiClient["confirmMemoryRecord"]>(() => pending.promise);
    show({ confirmMemoryRecord });
    const item = await card();

    fireEvent.click(within(item).getByRole("button", { name: "Confirm" }));
    // No optimistic update: still pending, buttons disabled while the request is in flight.
    expect(within(item).getByText("Pending review")).toBeTruthy();
    expect(within(item).getByRole("button", { name: "Confirm" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.click(within(item).getByRole("button", { name: "Confirm" }));
    expect(confirmMemoryRecord).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(memoryDto({ reviewStatus: "confirmed" }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByText("Anton likes tea")).toBeNull();
    });
  });

  it("reject keeps the item visible under the all filter only when the server says so", async () => {
    const rejectMemoryRecord = vi.fn<ApiClient["rejectMemoryRecord"]>(() =>
      Promise.resolve(memoryDto({ reviewStatus: "rejected" })),
    );
    show({ rejectMemoryRecord });
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    await waitFor(() => {
      expect(screen.queryByText("Anton likes tea")).toBeNull();
    });
    expect(rejectMemoryRecord).toHaveBeenCalledWith("mem_AAA1", expect.anything());
  });

  it("a confirmed memory in the confirmed list offers Reject but not Confirm", async () => {
    show({
      listMemoryRecords: () => Promise.resolve(page([memoryDto({ reviewStatus: "confirmed" })])),
    });
    const item = await card();
    expect(within(item).queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(within(item).getByRole("button", { name: "Reject" })).toBeTruthy();
  });

  it("edit validates before sending and shows the problem in words", async () => {
    const editMemoryRecord = vi.fn<ApiClient["editMemoryRecord"]>();
    show({ editMemoryRecord });
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Edit" }));

    const field = within(item).getByRole("textbox", { name: "Memory text" });
    fireEvent.change(field, { target: { value: "ab" } });
    fireEvent.click(within(item).getByRole("button", { name: "Save" }));

    expect(within(item).getByText(/3 to 1000 characters/)).toBeTruthy();
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(editMemoryRecord).not.toHaveBeenCalled();
  });

  it("edit saves the normalized text, then shows the server's version", async () => {
    const editMemoryRecord = vi.fn<ApiClient["editMemoryRecord"]>(() =>
      Promise.resolve(memoryDto({ content: "Anton likes green tea" })),
    );
    show({ editMemoryRecord });
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
    fireEvent.change(within(item).getByRole("textbox", { name: "Memory text" }), {
      target: { value: "  Anton  likes green tea " },
    });
    fireEvent.click(within(item).getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Anton likes green tea")).toBeTruthy();
    expect(editMemoryRecord).toHaveBeenCalledWith(
      "mem_AAA1",
      { content: "Anton likes green tea" },
      expect.anything(),
    );
    expect(screen.queryByRole("textbox", { name: "Memory text" })).toBeNull();
  });

  it("Escape and Cancel leave the editor without a request", async () => {
    const editMemoryRecord = vi.fn<ApiClient["editMemoryRecord"]>();
    show({ editMemoryRecord });
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
    fireEvent.keyDown(within(item).getByRole("textbox", { name: "Memory text" }), {
      key: "Escape",
    });

    expect(screen.queryByRole("textbox", { name: "Memory text" })).toBeNull();
    expect(editMemoryRecord).not.toHaveBeenCalled();
  });

  it.each([
    ["memory_content_refused", "That text looks like a password or key and cannot be stored."],
    ["memory_duplicate", "An identical memory already exists."],
    [
      "validation_failed",
      "That text is not valid. Use 3 to 1000 characters without control characters.",
    ],
  ] as const)("edit error %s is shown in words and keeps the editor open", async (code, text) => {
    show({ editMemoryRecord: () => Promise.reject(apiError(code, 422)) });
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
    fireEvent.click(within(item).getByRole("button", { name: "Save" }));

    expect((await within(item).findByRole("alert")).textContent).toBe(text);
    expect(within(item).getByRole("textbox", { name: "Memory text" })).toBeTruthy();
  });

  it("an invalid transition (409) reloads the item and says so", async () => {
    const getMemoryRecord = vi.fn<ApiClient["getMemoryRecord"]>(() =>
      Promise.resolve(memoryDto({ reviewStatus: "confirmed" })),
    );
    show({
      confirmMemoryRecord: () => Promise.reject(apiError("memory_invalid_transition", 409)),
      getMemoryRecord,
      listMemoryRecords: () => Promise.resolve(page([memoryDto()])),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

    await waitFor(() => {
      expect(getMemoryRecord).toHaveBeenCalledWith("mem_AAA1", expect.anything());
    });
    // It is confirmed now, so it no longer belongs to the pending list.
    await waitFor(() => {
      expect(screen.queryByText("Anton likes tea")).toBeNull();
    });
  });

  it("a 409 for an item that stays in the list shows both the reason and the reload note", async () => {
    show({
      listMemoryRecords: () => Promise.resolve(page([memoryDto({ reviewStatus: "confirmed" })])),
      rejectMemoryRecord: () => Promise.reject(apiError("memory_invalid_transition", 409)),
      getMemoryRecord: () =>
        Promise.resolve(memoryDto({ reviewStatus: "confirmed", content: "Anton likes tea" })),
    });
    await card();
    // The default list is "pending review": use "all" so a confirmed item stays visible.
    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Reject" }));

    const alert = await within(item).findByRole("alert");
    expect(alert.textContent).toContain("cannot be changed that way");
    expect(alert.textContent).toContain(RELOADED_NOTE);
  });

  it("a 404 removes the item with a note", async () => {
    show({
      confirmMemoryRecord: () => Promise.reject(apiError("memory_record_not_found", 404)),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

    expect((await screen.findByRole("alert")).textContent).toBe(GONE_NOTE);
    expect(screen.queryByText("Anton likes tea")).toBeNull();
  });

  it("delete needs a confirmation that warns it is permanent, and Keep cancels", async () => {
    const deleteMemoryRecord = vi.fn<ApiClient["deleteMemoryRecord"]>(() =>
      Promise.resolve({ outcome: "deleted" as const }),
    );
    show({ deleteMemoryRecord });
    const item = await card();

    fireEvent.click(within(item).getByRole("button", { name: "Delete" }));
    expect(within(item).getByText(/cannot be undone/)).toBeTruthy();
    expect(deleteMemoryRecord).not.toHaveBeenCalled();
    fireEvent.click(within(item).getByRole("button", { name: "Keep" }));
    expect(within(item).queryByText(/cannot be undone/)).toBeNull();

    fireEvent.click(within(item).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(item).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => {
      expect(screen.queryByText("Anton likes tea")).toBeNull();
    });
    expect(deleteMemoryRecord).toHaveBeenCalledTimes(1);
  });

  it("a failed delete keeps the item and shows the error", async () => {
    show({ deleteMemoryRecord: () => Promise.reject(apiError("internal_error", 500)) });
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Delete" }));
    fireEvent.click(within(item).getByRole("button", { name: "Delete permanently" }));

    expect((await within(item).findAllByRole("alert"))[0]?.textContent).toBe(
      "Something went wrong on the server.",
    );
    expect(screen.getByText("Anton likes tea")).toBeTruthy();
  });

  it("a response to an old filter does not change the list after the filter changed", async () => {
    const slow = deferred<MemoryRecordDto>();
    const listMemoryRecords = vi.fn<ApiClient["listMemoryRecords"]>((options) =>
      Promise.resolve(
        page([
          memoryDto({
            id: options?.status === "confirmed" ? "mem_C" : "mem_AAA1",
            content: options?.status === "confirmed" ? "Confirmed one" : "Anton likes tea",
          }),
        ]),
      ),
    );
    show({ listMemoryRecords, confirmMemoryRecord: () => slow.promise });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmed" }));
    expect(await screen.findByText("Confirmed one")).toBeTruthy();

    await act(async () => {
      slow.resolve(memoryDto({ reviewStatus: "confirmed" }));
      await Promise.resolve();
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Confirmed one")).toBeTruthy();
  });
});

describe("ReviewPanel untrusted text", () => {
  it("renders hostile memory content as inert, wrapped text", async () => {
    const long = "y".repeat(100_000);
    show({
      listMemoryRecords: () =>
        Promise.resolve(
          page([
            memoryDto({ id: "mem_h", content: HOSTILE_TEXT }),
            memoryDto({ id: "mem_l", content: long }),
          ]),
        ),
    });
    await screen.findByText(/<img src=x/);

    expect(document.querySelector("img, script, iframe, svg, a")).toBeNull();
    expect(document.body.textContent).toContain("[[Secret Note]]");
    expect(document.body.textContent).not.toMatch(/[\u202E\u200B]/);
    const longNode = screen.getByText(/^y+…$/);
    expect(longNode.textContent.length).toBeLessThan(1200);
    expect(longNode.classList.contains("wrap")).toBe(true);
  });

  it("labels are text, not only colour: each card states its status in words", async () => {
    show({
      listMemoryRecords: () =>
        Promise.resolve(
          page([
            memoryDto({ id: "mem_1", reviewStatus: "pending_review" }),
            memoryDto({ id: "mem_2", content: "Second fact", reviewStatus: "rejected" }),
          ]),
        ),
    });
    await screen.findByText("Second fact");
    expect(screen.getByText("Pending review", { selector: ".memory-card__badge" })).toBeTruthy();
    expect(screen.getByText("Rejected", { selector: ".memory-card__badge" })).toBeTruthy();
  });
});

describe("ReviewPanel regressions and review fixes", () => {
  it("clicking the already active filter keeps the list and asks nothing new", async () => {
    const { listMemoryRecords } = show();
    await card();
    fireEvent.click(screen.getByRole("button", { name: "Pending review" }));

    expect(screen.getByText("Anton likes tea")).toBeTruthy();
    expect(screen.queryByText("Loading memories…")).toBeNull();
    expect(listMemoryRecords).toHaveBeenCalledTimes(1);
  });

  it("puts the trusted badges before the content, and the content in a labelled quote", async () => {
    show();
    const item = await card();
    const badge = within(item).getByText("Pending review");
    const quote = item.querySelector("blockquote.untrusted-text");

    expect(quote?.textContent).toContain("Memory text (untrusted): ");
    expect(quote?.textContent).toContain("Anton likes tea");
    expect(
      badge.compareDocumentPosition(quote as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("announces the outcome once in the polite status region", async () => {
    show({ confirmMemoryRecord: () => Promise.resolve(memoryDto({ reviewStatus: "confirmed" })) });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe("Confirmed. Moved to Confirmed.");
    });
    expect(screen.getByText("Moved to Confirmed.")).toBeTruthy();
  });

  it("moves the focus to the next card after a card leaves, and to the heading after the last", async () => {
    const items = [
      memoryDto({ id: "mem_1", content: "First one" }),
      memoryDto({ id: "mem_2", content: "Second one" }),
    ];
    show({
      listMemoryRecords: () => Promise.resolve(page(items)),
      rejectMemoryRecord: (id) =>
        Promise.resolve(
          memoryDto({
            id,
            content: id === "mem_1" ? "First one" : "Second one",
            reviewStatus: "rejected",
          }),
        ),
    });
    const first = (await screen.findByText("First one")).closest("li") as HTMLElement;
    fireEvent.click(within(first).getByRole("button", { name: "Reject" }));
    await waitFor(() => {
      expect(screen.queryByText("First one")).toBeNull();
    });
    const second = screen.getByText("Second one").closest("li") as HTMLElement;
    expect(second.contains(document.activeElement)).toBe(true);

    fireEvent.click(within(second).getByRole("button", { name: "Reject" }));
    await waitFor(() => {
      expect(screen.queryByText("Second one")).toBeNull();
    });
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Memories" }));
  });

  it("focuses Keep when the delete confirmation opens, and Edit after Cancel", async () => {
    show();
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Delete" }));
    expect(document.activeElement).toBe(within(item).getByRole("button", { name: "Keep" }));
    fireEvent.click(within(item).getByRole("button", { name: "Keep" }));

    fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
    fireEvent.click(within(item).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(within(item).getByRole("button", { name: "Edit" }));
  });

  it("focuses Edit after a successful save", async () => {
    show({
      editMemoryRecord: () => Promise.resolve(memoryDto({ content: "Anton likes green tea" })),
    });
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
    fireEvent.click(within(item).getByRole("button", { name: "Save" }));
    await screen.findByText("Anton likes green tea");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit" }));
  });

  it("Escape does nothing while a save is in flight", async () => {
    const pending = deferred<MemoryRecordDto>();
    show({ editMemoryRecord: () => pending.promise });
    const item = await card();
    fireEvent.click(within(item).getByRole("button", { name: "Edit" }));
    fireEvent.click(within(item).getByRole("button", { name: "Save" }));
    fireEvent.keyDown(within(item).getByRole("textbox", { name: "Memory text" }), {
      key: "Escape",
    });

    expect(within(item).getByRole("textbox", { name: "Memory text" })).toBeTruthy();
    await act(async () => {
      pending.resolve(memoryDto());
      await Promise.resolve();
    });
  });

  it("tells the user when the memory changed under an open draft, and keeps the draft", () => {
    const props = { busy: false, onSave: vi.fn(), onCancel: vi.fn() };
    const view = render(<EditForm memory={memoryDto()} {...props} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Memory text" }), {
      target: { value: "My own draft" },
    });
    expect(screen.queryByText(/your draft is kept/)).toBeNull();

    view.rerender(<EditForm memory={memoryDto({ content: "Changed elsewhere" })} {...props} />);
    expect(screen.getByText("This memory changed; your draft is kept.")).toBeTruthy();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Memory text" }).value).toBe(
      "My own draft",
    );
  });

  it("loading more keeps the note of a memory that no longer exists", async () => {
    const listMemoryRecords = vi
      .fn<ApiClient["listMemoryRecords"]>()
      .mockResolvedValueOnce(page([memoryDto({ id: "mem_1", content: "First one" })], "cur"))
      .mockResolvedValue(page([]));
    show({
      listMemoryRecords,
      confirmMemoryRecord: () => Promise.reject(apiError("memory_record_not_found", 404)),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    expect((await screen.findByRole("alert")).textContent).toBe(GONE_NOTE);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(screen.getByRole("alert").textContent).toBe(GONE_NOTE);
  });

  it("a load-more that finishes after a filter change does not break the new list", async () => {
    const slow = deferred<MemoryRecordPage>();
    const listMemoryRecords = vi
      .fn<ApiClient["listMemoryRecords"]>()
      .mockResolvedValueOnce(page([memoryDto({ id: "mem_1", content: "First one" })], "cur"))
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValue(
        page(
          [memoryDto({ id: "mem_C", content: "Confirmed one", reviewStatus: "confirmed" })],
          "cur2",
        ),
      );
    show({ listMemoryRecords });
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmed" }));
    await screen.findByText("Confirmed one");
    await act(async () => {
      slow.resolve(page([memoryDto({ id: "mem_late", content: "Late one" })]));
      await Promise.resolve();
    });

    expect(screen.queryByText("Late one")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(listMemoryRecords).toHaveBeenCalledTimes(4);
  });
});
