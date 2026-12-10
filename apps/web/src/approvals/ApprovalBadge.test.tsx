import type { ApiClient } from "@anton/api-client";
import type { ApprovalDto } from "@anton/shared";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProvider } from "../app/ApiProvider.js";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { renderWithRouter } from "../testing/render-with-router.js";
import { ApprovalBadge } from "./ApprovalBadge.js";
import { ApprovalsPage } from "./ApprovalsPage.js";
import { ApprovalsProvider } from "./ApprovalsProvider.js";

afterEach(cleanup);

function dto(id: string): ApprovalDto {
  return {
    id,
    runId: "run_01",
    conversationId: "conv_01",
    toolId: "obsidian.create",
    toolName: "Create note",
    risk: "medium",
    summary: "s",
    status: "pending",
    createdAt: "2026-12-10T09:55:00.000Z",
    expiresAt: "2026-12-10T10:05:00.000Z",
    decidedAt: null,
    overdue: false,
  };
}

function shell(overrides: Partial<ApiClient>, ui = <ApprovalBadge />) {
  const client = createFakeApiClient(undefined, overrides);
  return renderWithRouter(
    <ApiProvider client={client}>
      <ApprovalsProvider pollMs={60_000}>{ui}</ApprovalsProvider>
    </ApiProvider>,
  );
}

describe("ApprovalBadge", () => {
  it("shows the server's pending count and links to /approvals", async () => {
    shell({
      listApprovals: () => Promise.resolve({ items: [dto("apr_1"), dto("apr_2")], hasMore: false }),
    });
    const link = await screen.findByRole("link", { name: /Approvals/ });
    await waitFor(() => {
      expect(screen.getByText("(2 pending)", { exact: false })).toBeTruthy();
    });
    expect(link.getAttribute("href")).toBe("/approvals");
  });

  it("shows no count when nothing is pending and survives a failed poll", async () => {
    const listApprovals = vi.fn<ApiClient["listApprovals"]>(() =>
      Promise.reject(new Error("down")),
    );
    shell({ listApprovals });
    expect(await screen.findByRole("link", { name: /Approvals/ })).toBeTruthy();
    expect(screen.queryByText(/\(\d+ pending\)/)).toBeNull();
    await waitFor(() => {
      expect(screen.getByText(/Could not refresh approvals/)).toBeTruthy();
    });
  });
});

describe("ApprovalsPage", () => {
  it("lists a card per pending approval and an empty state", async () => {
    shell(
      {
        listApprovals: () => Promise.resolve({ items: [dto("apr_1")], hasMore: false }),
        getApproval: (id) =>
          Promise.resolve({
            ...dto(id),
            argumentsHash: "a".repeat(64),
            arguments: { state: "shown" as const, text: "{}", truncated: false },
          }),
      },
      <ApprovalsPage nowMs={() => Date.parse("2026-12-10T10:00:00.000Z")} />,
    );
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open conversation" })).toBeTruthy();
    cleanup();

    shell(
      { listApprovals: () => Promise.resolve({ items: [], hasMore: false }) },
      <ApprovalsPage />,
    );
    expect(await screen.findByText(/Nothing is waiting/)).toBeTruthy();
  });
});

describe("ApprovalsPage after a decision", () => {
  it("keeps the decided card with its outcome and does not lose focus", async () => {
    let pendingNow = [dto("apr_1")];
    const view = shell(
      {
        listApprovals: () => Promise.resolve({ items: pendingNow, hasMore: false }),
        getApproval: (id) =>
          Promise.resolve({
            ...dto(id),
            argumentsHash: "a".repeat(64),
            arguments: { state: "shown" as const, text: "{}", truncated: false },
          }),
        reject: () => {
          pendingNow = [];
          return Promise.resolve({
            outcome: "decided" as const,
            status: "rejected" as const,
            resumed: true,
          });
        },
      },
      <ApprovalsPage nowMs={() => Date.parse("2026-12-10T10:00:00.000Z")} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(await screen.findByText(/Rejected\. Anton was told/)).toBeTruthy();
    // The list refresh after the decision does not remove the card.
    await waitFor(() => {
      expect(screen.getByText(/Rejected\. Anton was told/)).toBeTruthy();
    });
    expect(document.activeElement).not.toBe(document.body);
    view.unmount();
  });
});
