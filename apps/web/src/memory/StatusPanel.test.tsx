import type { ApiClient } from "@anton/api-client";
import type { MemoryReindexResponse, MemoryStatusResponse } from "@anton/shared";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiError, deferred, renderWithApi, statusDto } from "./memory-fixtures.js";
import { NO_VAULT_MESSAGE } from "./memory-errors.js";
import { MemoryAnnouncer } from "./announcer.js";
import { StatusPanel } from "./StatusPanel.js";
import { ERROR_CODE_TEXT } from "./status-text.js";
import { MAX_POLLS, STATUS_POLL_MS } from "./use-index-status.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const COMPLETED: MemoryReindexResponse = {
  outcome: "completed",
  indexed: 2,
  unchanged: 5,
  removed: 1,
  failed: 0,
  skippedDeletion: false,
};

async function show(
  overrides: Partial<ApiClient> = {},
  status: MemoryStatusResponse = statusDto(),
) {
  const getMemoryStatus = vi.fn<ApiClient["getMemoryStatus"]>(() => Promise.resolve(status));
  const view = renderWithApi(<StatusPanel />, { getMemoryStatus, ...overrides });
  await act(async () => {
    await Promise.resolve();
  });
  return { getMemoryStatus, ...view };
}

describe("StatusPanel", () => {
  it("shows counts, last run and watcher as text", async () => {
    await show();

    expect(screen.getByText("12")).toBeTruthy();
    expect(screen.getByText("40")).toBeTruthy();
    expect(screen.getByText(/Running: changes in the vault/)).toBeTruthy();
    expect(screen.getByText(/Completed by a manual reindex, 2026-03-01 10:20 UTC/)).toBeTruthy();
  });

  it.each([
    ["running", /Running/],
    ["degraded", /Degraded: watching failed/],
    ["disabled", /Off: the index updates on startup/],
  ] as const)("describes the %s watcher in words", async (watcher, pattern) => {
    await show({}, statusDto({ watcher }));
    expect(screen.getByText(pattern)).toBeTruthy();
  });

  it("shows recent error codes as fixed words, never a raw code or path", async () => {
    await show(
      {},
      statusDto({
        recentErrors: [
          { code: "vault_unavailable", at: "2026-03-01T10:00:00.000Z" },
          { code: "index_failed", at: "2026-03-01T11:00:00.000Z" },
        ],
      }),
    );
    expect(screen.getByText(ERROR_CODE_TEXT.vault_unavailable)).toBeTruthy();
    expect(screen.getByText(ERROR_CODE_TEXT.index_failed)).toBeTruthy();
    expect(document.body.textContent).not.toContain("vault_unavailable");
  });

  it("explains a failed last run and a skipped deletion", async () => {
    await show(
      {},
      statusDto({
        lastRun: {
          finishedAt: "2026-03-01T10:20:30.000Z",
          trigger: "startup",
          outcome: "failed",
          errorCode: "vault_empty_refused",
          skippedDeletion: true,
        },
      }),
    );
    expect(screen.getByText(/Failed at startup/)).toBeTruthy();
    expect(screen.getByText(new RegExp(ERROR_CODE_TEXT.vault_empty_refused))).toBeTruthy();
    expect(screen.getByText(/Removing notes was skipped/)).toBeTruthy();
  });

  it("says no run yet", async () => {
    await show({}, statusDto({ lastRun: null }));
    expect(screen.getByText("No run yet.")).toBeTruthy();
  });

  it("says there is no vault for memory_disabled and offers no Reindex", async () => {
    await show({ getMemoryStatus: () => Promise.reject(apiError("memory_disabled", 503)) });
    expect(screen.getByText(NO_VAULT_MESSAGE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reindex" })).toBeNull();
  });

  it("shows a fixed error with Try again for another failure", async () => {
    await show({ getMemoryStatus: () => Promise.reject(apiError("internal_error", 500)) });
    expect(screen.getByRole("alert").textContent).toContain("Something went wrong on the server.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  describe("reindex", () => {
    it("is single-flight: disabled while running, one request for two clicks, then shows counts", async () => {
      const pending = deferred<MemoryReindexResponse>();
      const reindexMemory = vi.fn<ApiClient["reindexMemory"]>(() => pending.promise);
      const { getMemoryStatus } = await show({ reindexMemory });

      const button = screen.getByRole("button", { name: "Reindex" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(reindexMemory).toHaveBeenCalledTimes(1);
      expect(reindexMemory.mock.calls[0]?.[0]).toMatchObject({ force: false });
      expect(screen.getByRole("button", { name: "Reindexing…" }).hasAttribute("disabled")).toBe(
        true,
      );

      await act(async () => {
        pending.resolve(COMPLETED);
        await Promise.resolve();
      });
      expect(
        screen.getByText(/Reindex finished: 2 indexed, 5 unchanged, 1 removed, 0 failed/),
      ).toBeTruthy();
      expect(getMemoryStatus).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Reindex" }).hasAttribute("disabled")).toBe(false);
    });

    it("shows already_running as information, not an error, and refreshes on a bounded interval", async () => {
      const reindexMemory = vi.fn<ApiClient["reindexMemory"]>(() =>
        Promise.resolve({ outcome: "already_running" as const }),
      );
      const { getMemoryStatus } = await show({ reindexMemory });
      fireEvent.click(screen.getByRole("button", { name: "Reindex" }));
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByText(/already running/)).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();

      const before = getMemoryStatus.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * 2);
      });
      expect(getMemoryStatus.mock.calls.length).toBe(before + 2);

      // It stops by itself after a bounded number of polls.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * (MAX_POLLS + 10));
      });
      const settled = getMemoryStatus.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * 5);
      });
      expect(getMemoryStatus.mock.calls.length).toBe(settled);
    });

    it("clears its polling timer and aborts requests on unmount", async () => {
      const reindexMemory = vi.fn<ApiClient["reindexMemory"]>(() =>
        Promise.resolve({ outcome: "already_running" as const }),
      );
      const { getMemoryStatus, unmount } = await show({ reindexMemory });
      fireEvent.click(screen.getByRole("button", { name: "Reindex" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      unmount();
      expect(vi.getTimerCount()).toBe(0);
      const calls = getMemoryStatus.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * 3);
      });
      expect(getMemoryStatus.mock.calls.length).toBe(calls);
    });

    it("shows a fixed message when the vault could not be listed", async () => {
      await show({ reindexMemory: () => Promise.reject(apiError("memory_unavailable", 503)) });
      fireEvent.click(screen.getByRole("button", { name: "Reindex" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole("alert").textContent).toMatch(/Nothing was changed/);
      expect(screen.getByRole("button", { name: "Reindex" }).hasAttribute("disabled")).toBe(false);
    });

    it("force needs a confirmation that warns about an empty vault, and Cancel sends nothing", async () => {
      const reindexMemory = vi.fn<ApiClient["reindexMemory"]>(() => Promise.resolve(COMPLETED));
      await show({ reindexMemory });

      fireEvent.click(screen.getByRole("button", { name: "Force reindex…" }));
      expect(screen.getByText(/would purge the whole index/)).toBeTruthy();
      expect(reindexMemory).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByText(/would purge the whole index/)).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Force reindex…" }));
      fireEvent.click(screen.getByRole("button", { name: "Force reindex" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(reindexMemory.mock.calls[0]?.[0]).toMatchObject({ force: true });
    });

    it("tells the user when the deletion was skipped", async () => {
      await show({ reindexMemory: () => Promise.resolve({ ...COMPLETED, skippedDeletion: true }) });
      fireEvent.click(screen.getByRole("button", { name: "Reindex" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText(/skipped because the vault looked empty/)).toBeTruthy();
    });
  });

  describe("polling hardening", () => {
    async function startPolling(getMemoryStatus: ApiClient["getMemoryStatus"]) {
      renderWithApi(<StatusPanel />, {
        getMemoryStatus,
        reindexMemory: () => Promise.resolve({ outcome: "already_running" as const }),
      });
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole("button", { name: "Reindex" }));
      await act(async () => {
        await Promise.resolve();
      });
    }

    it("skips a poll tick while the previous request is still out", async () => {
      const slow = deferred<MemoryStatusResponse>();
      const getMemoryStatus = vi
        .fn<ApiClient["getMemoryStatus"]>()
        .mockResolvedValueOnce(statusDto())
        .mockResolvedValueOnce(statusDto())
        .mockImplementation(() => slow.promise);
      await startPolling(getMemoryStatus);
      const before = getMemoryStatus.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * 4);
      });
      expect(getMemoryStatus.mock.calls.length).toBe(before + 1);
    });

    it("gives up after the bounded polls with a notice and a manual refresh", async () => {
      const getMemoryStatus = vi.fn<ApiClient["getMemoryStatus"]>(() =>
        Promise.resolve(statusDto()),
      );
      await startPolling(getMemoryStatus);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STATUS_POLL_MS * (MAX_POLLS + 1));
      });

      expect(screen.getByText("Still running; refresh to check again.")).toBeTruthy();
      const before = getMemoryStatus.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
      expect(getMemoryStatus.mock.calls.length).toBe(before + 1);
    });

    it("announces a finished reindex once", async () => {
      renderWithApi(
        <MemoryAnnouncer>
          <StatusPanel />
        </MemoryAnnouncer>,
        {
          getMemoryStatus: () => Promise.resolve(statusDto()),
          reindexMemory: () => Promise.resolve(COMPLETED),
        },
      );
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole("button", { name: "Reindex" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole("status").textContent).toBe("Reindex finished: 2 indexed, 1 removed");
    });
  });
});
