import type { AuditEventDto } from "@anton/shared";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../memory/memory-fixtures.js";
import { AuditPage } from "./AuditPage.js";

afterEach(cleanup);

const HASH = "c".repeat(64);

function event(overrides: Partial<AuditEventDto> = {}): AuditEventDto {
  return {
    id: "aud_1",
    occurredAt: "2026-03-01T10:20:30.000Z",
    type: "policy.decision",
    actor: "system",
    resourceType: "run",
    resourceId: "run_1",
    runId: "run_1",
    metadata: {
      toolId: "obsidian.create",
      argumentsHash: HASH,
      decision: "require_approval",
      reason: "medium_risk_needs_approval",
    },
    ...overrides,
  };
}

describe("AuditPage", () => {
  it("shows time, type, resource, result and ids as text, never a full metadata dump", async () => {
    renderWithApi(<AuditPage />, {
      listAudit: () => Promise.resolve({ items: [event()], hasMore: false, nextCursor: null }),
    });
    expect(await screen.findByText("policy.decision")).toBeTruthy();
    expect(screen.getByText("2026-03-01 10:20 UTC")).toBeTruthy();
    expect(screen.getByText("run run_1")).toBeTruthy();
    expect(screen.getByText("require_approval: medium_risk_needs_approval")).toBeTruthy();
    expect(screen.getByText(/obsidian\.create hash cccccccccccc/)).toBeTruthy();
    // The full hash is not dumped.
    expect(document.body.textContent).not.toContain(HASH);
  });

  it("renders hostile text inertly, as plain text", async () => {
    const hostile = '<img src=x onerror="alert(1)">‮evil';
    renderWithApi(<AuditPage />, {
      listAudit: () =>
        Promise.resolve({
          items: [event({ resourceId: hostile, metadata: { status: hostile } })],
          hasMore: false,
          nextCursor: null,
        }),
    });
    await screen.findByText("policy.decision");
    expect(document.querySelector("img")).toBeNull();
    expect(document.body.textContent).not.toContain("‮");
  });

  it("shows an empty state and an error with a retry", async () => {
    const listAudit = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ items: [], hasMore: false, nextCursor: null });
    renderWithApi(<AuditPage />, { listAudit });
    expect(await screen.findByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Nothing has been recorded yet.")).toBeTruthy();
  });

  it("filters by type and loads more with the server cursor", async () => {
    const listAudit = vi
      .fn()
      .mockResolvedValueOnce({ items: [event()], hasMore: true, nextCursor: "next-1" })
      .mockResolvedValueOnce({
        items: [event({ id: "aud_2", type: "run.finished", metadata: { status: "completed" } })],
        hasMore: false,
        nextCursor: null,
      })
      .mockResolvedValue({ items: [], hasMore: false, nextCursor: null });
    renderWithApi(<AuditPage />, { listAudit });
    await screen.findByText("policy.decision");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("run.finished");
    expect(listAudit).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "next-1" }));
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "approval.consumed" } });
    await waitFor(() => {
      expect(listAudit).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: "approval.consumed" }),
      );
    });
  });

  it("offers no way to change or remove an event", async () => {
    renderWithApi(<AuditPage />, {
      listAudit: () => Promise.resolve({ items: [event()], hasMore: false, nextCursor: null }),
    });
    await screen.findByText("policy.decision");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});
