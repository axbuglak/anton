import type { ApiClient } from "@anton/api-client";
import type { ApprovalDetail } from "@anton/shared";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiError, deferred, renderWithApi } from "../memory/memory-fixtures.js";
import { ApprovalCard } from "./ApprovalCard.js";
import { formatCountdown } from "./approval-text.js";

afterEach(cleanup);

const HASH = "ab".repeat(32);
const NOW = Date.parse("2026-12-10T10:00:00.000Z");
const HOSTILE = '<img src=x onerror="alert(1)"> **bold** [x](javascript:alert(1)) evil‮file';

function detail(overrides: Partial<ApprovalDetail> = {}): ApprovalDetail {
  return {
    id: "apr_01",
    runId: "run_01",
    conversationId: "conv_01",
    toolId: "obsidian.create",
    toolName: "Create note",
    risk: "medium",
    summary: `Create note; Folder: "Anton/Inbox"`,
    status: "pending",
    createdAt: "2026-12-10T09:55:00.000Z",
    expiresAt: "2026-12-10T10:05:00.000Z",
    decidedAt: null,
    overdue: false,
    argumentsHash: HASH,
    arguments: { state: "shown", text: '{\n  "folder": "Anton/Inbox"\n}', truncated: false },
    ...overrides,
  };
}

function show(value: ApprovalDetail, overrides: Partial<ApiClient> = {}, now = NOW) {
  const getApproval = vi.fn<ApiClient["getApproval"]>(() => Promise.resolve(value));
  const onChanged = vi.fn();
  const view = renderWithApi(
    <ApprovalCard approvalId="apr_01" onChanged={onChanged} nowMs={() => now} />,
    { getApproval, ...overrides },
  );
  return { getApproval, onChanged, ...view };
}

describe("ApprovalCard", () => {
  it("shows name, risk, summary, exact arguments, countdown and the full hash on expand", async () => {
    show(detail());
    expect(await screen.findByText(/Anton asks to run: Create note/)).toBeTruthy();
    expect(screen.getByText(/Risk: medium · expires in 5:00/)).toBeTruthy();
    expect(screen.getByText(/Folder: "Anton\/Inbox"/)).toBeTruthy();
    expect(document.querySelector("pre")?.textContent).toContain('"folder": "Anton/Inbox"');
    expect(screen.getByText(HASH)).toBeTruthy();
  });

  it("does not focus Approve on its own, and styles medium risk as destructive", async () => {
    show(detail());
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(document.activeElement).not.toBe(approve);
    expect(document.activeElement).toBe(document.body);
    expect(approve.className).toContain("button--danger");
  });

  it("keeps Approve plain for low risk", async () => {
    show(detail({ risk: "low" }));
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(approve.className).not.toContain("button--danger");
  });

  it("renders hostile text as plain text only", async () => {
    show(
      detail({
        summary: HOSTILE,
        toolName: HOSTILE,
        arguments: {
          state: "shown",
          text: `{\n  "body": ${JSON.stringify(HOSTILE)}\n}`,
          truncated: false,
        },
      }),
    );
    await screen.findByRole("button", { name: "Approve" });
    const card = document.querySelector(".approval-card");
    expect(card?.querySelector("img, script, a")).toBeNull();
    expect(card?.textContent).toContain("<img src=x");
    expect(card?.textContent).not.toContain("‮");
    expect(card?.textContent).toContain("**bold**");
  });

  it("sends the decision with the hash and changes only after the server answers", async () => {
    const pending = deferred<{ outcome: "decided"; status: "approved"; resumed: boolean }>();
    const approve = vi.fn<ApiClient["approve"]>(() => pending.promise);
    const { onChanged } = show(detail(), { approve });
    const button = await screen.findByRole("button", { name: "Approve" });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledWith("apr_01", { argumentsHash: HASH });
    expect((screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "Reject" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByText(/Approved\./)).toBeNull();

    await act(async () => {
      pending.resolve({ outcome: "decided", status: "approved", resumed: true });
      await pending.promise;
    });
    expect(await screen.findByText(/Approved\. Anton continues\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(onChanged).toHaveBeenCalled();
  });

  it("rejects without a hash and shows the outcome", async () => {
    const reject = vi.fn<ApiClient["reject"]>(() =>
      Promise.resolve({ outcome: "decided" as const, status: "rejected" as const, resumed: true }),
    );
    show(detail(), { reject });
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(await screen.findByText(/Rejected\. Anton was told you declined\./)).toBeTruthy();
    expect(reject).toHaveBeenCalledWith("apr_01");
  });

  it.each([
    ["approval_stale", /already decided/],
    ["approval_expired", /has expired/],
    ["approval_hash_mismatch", /changed since you looked/],
  ] as const)("shows %s and offers no action", async (code, text) => {
    const approve = vi.fn<ApiClient["approve"]>(() => Promise.reject(apiError(code, 409)));
    show(detail(), { approve });
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
  });

  it("offers no action for a closed approval, an expired clock or withheld arguments", async () => {
    show(detail({ status: "rejected", arguments: { state: "not_shown" } }));
    expect(await screen.findByText(/This approval is rejected/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    cleanup();

    show(detail(), {}, Date.parse("2026-12-10T10:06:00.000Z"));
    expect(await screen.findByText(/has expired\. No action is possible/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    cleanup();

    show(detail({ arguments: { state: "mismatch" } }));
    expect(await screen.findByText(/does not match this approval/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("answers a vanished approval with a fixed text", async () => {
    renderWithApi(<ApprovalCard approvalId="apr_01" onChanged={() => undefined} />, {
      getApproval: () => Promise.reject(apiError("not_found", 404)),
    });
    await waitFor(() => {
      expect(screen.getByText(/no longer exists/)).toBeTruthy();
    });
  });

  it("counts down from the injected clock", async () => {
    let now = NOW;
    const getApproval = vi.fn<ApiClient["getApproval"]>(() => Promise.resolve(detail()));
    vi.useFakeTimers();
    try {
      renderWithApi(
        <ApprovalCard approvalId="apr_01" onChanged={() => undefined} nowMs={() => now} />,
        { getApproval },
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText(/expires in 5:00/)).toBeTruthy();
      now += 61_000;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(screen.getByText(/expires in 3:59/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("formatCountdown", () => {
  it("is null at or after expiry and for a bad time", () => {
    expect(formatCountdown("2026-12-10T10:00:00.000Z", NOW)).toBeNull();
    expect(formatCountdown("nope", NOW)).toBeNull();
    expect(formatCountdown("2026-12-10T10:00:09.000Z", NOW)).toBe("0:09");
  });
});

describe("ApprovalCard failures and limits", () => {
  it("offers Reject only for a shortened request and for a closed status", async () => {
    show(detail({ arguments: { state: "shown", text: "{}", truncated: true } }));
    expect(await screen.findByRole("button", { name: "Reject" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByText(/cannot be approved/)).toBeTruthy();
    cleanup();
    // A closed approval whose arguments were still passed in: no buttons at all.
    show(detail({ status: "consumed" }));
    await screen.findByText(/This approval is consumed/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
  });

  it.each([
    ["a network failure", () => Promise.reject(new Error("offline"))],
    ["a 500", () => Promise.reject(apiError("internal_error", 500))],
  ])("keeps working buttons after %s", async (_name, fail) => {
    const approve = vi.fn<ApiClient["approve"]>(fail);
    show(detail(), { approve });
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/could not be sent/)).toBeTruthy();
    const again = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
  });

  it("shows a gone state when the decision answers 404", async () => {
    const reject = vi.fn<ApiClient["reject"]>(() => Promise.reject(apiError("not_found", 404)));
    show(detail(), { reject });
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(await screen.findByText(/no longer exists/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
  });

  it("shows not_reviewable and re-reads the detail after a refusal", async () => {
    const approve = vi.fn<ApiClient["approve"]>(() =>
      Promise.reject(apiError("approval_not_reviewable", 409)),
    );
    const { getApproval } = show(detail(), { approve });
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/cannot be approved/)).toBeTruthy();
    await waitFor(() => {
      expect(getApproval).toHaveBeenCalledTimes(2);
    });
  });

  it("offers a retry after a failed load", async () => {
    let calls = 0;
    const getApproval = vi.fn<ApiClient["getApproval"]>(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("down")) : Promise.resolve(detail());
    });
    renderWithApi(
      <ApprovalCard approvalId="apr_01" onChanged={() => undefined} nowMs={() => NOW} />,
      {
        getApproval,
      },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("moves focus to the expired status when the countdown ends under a focused button", async () => {
    let now = NOW;
    vi.useFakeTimers();
    try {
      renderWithApi(
        <ApprovalCard approvalId="apr_01" onChanged={() => undefined} nowMs={() => now} />,
        { getApproval: () => Promise.resolve(detail()) },
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      screen.getByRole("button", { name: "Reject" }).focus();
      now = Date.parse("2026-12-10T10:06:00.000Z");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(document.activeElement?.textContent).toMatch(/has expired/);
    } finally {
      vi.useRealTimers();
    }
  });
});
