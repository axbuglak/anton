import type { ApiClient } from "@anton/api-client";
import type { IntegrationDetail } from "@anton/shared";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiError, HOSTILE_TEXT, renderWithApi } from "../memory/memory-fixtures.js";
import { IntegrationsPage } from "./IntegrationsPage.js";

afterEach(cleanup);

const LIST_HASH = "ab".repeat(32);
const ECHO_HASH = "cd".repeat(32);
const HELPER_HASH = "ef".repeat(32);

function detail(overrides: Partial<IntegrationDetail> = {}): IntegrationDetail {
  return {
    id: "native",
    kind: "native",
    displayName: "Built-in tools",
    enabled: true,
    configEnabled: true,
    status: "ok",
    health: null,
    toolCount: 1,
    enabledToolCount: 1,
    needsReviewCount: 0,
    tools: [
      {
        id: "system.get_time",
        name: "Current time",
        enabled: true,
        toolEnabled: true,
        risk: "low",
        source: "native",
      },
    ],
    review: null,
    ...overrides,
  };
}

function mcpDetail(overrides: Partial<IntegrationDetail> = {}): IntegrationDetail {
  return detail({
    id: "mcp.fake",
    kind: "mcp",
    displayName: "fake",
    status: "needs_review",
    health: {
      state: "connected",
      lastErrorCode: null,
      circuit: "closed",
      inFlightCalls: 0,
      failedAttempts: 0,
    },
    toolCount: 1,
    enabledToolCount: 1,
    needsReviewCount: 1,
    tools: [
      {
        id: "mcp.fake.echo",
        name: "fake: echo",
        enabled: true,
        toolEnabled: true,
        risk: "low",
        source: "mcp",
      },
    ],
    review: {
      toolListHash: LIST_HASH,
      updatedAt: "2026-12-11T10:00:00.000Z",
      tools: [
        { name: "echo", definitionHash: ECHO_HASH, status: "approved", suspiciousCodes: [] },
        {
          name: "helper",
          definitionHash: HELPER_HASH,
          status: "needs_review",
          suspiciousCodes: ["override_instructions"],
        },
      ],
    },
    ...overrides,
  });
}

function summaryOf(item: IntegrationDetail) {
  return {
    id: item.id,
    kind: item.kind,
    displayName: item.displayName,
    enabled: item.enabled,
    configEnabled: item.configEnabled,
    status: item.status,
    health: item.health,
    toolCount: item.toolCount,
    enabledToolCount: item.enabledToolCount,
    needsReviewCount: item.needsReviewCount,
  };
}

function show(items: IntegrationDetail[], overrides: Partial<ApiClient> = {}) {
  const listIntegrations = vi.fn<ApiClient["listIntegrations"]>(() =>
    Promise.resolve({
      items: items.map((item) => ({
        id: item.id,
        kind: item.kind,
        displayName: item.displayName,
        enabled: item.enabled,
        configEnabled: item.configEnabled,
        status: item.status,
        health: item.health,
        toolCount: item.toolCount,
        enabledToolCount: item.enabledToolCount,
        needsReviewCount: item.needsReviewCount,
      })),
    }),
  );
  const getIntegration = vi.fn<ApiClient["getIntegration"]>((id) => {
    const found = items.find((item) => item.id === id);
    return found === undefined
      ? Promise.reject(apiError("not_found", 404))
      : Promise.resolve(found);
  });
  const view = renderWithApi(<IntegrationsPage />, {
    listIntegrations,
    getIntegration,
    ...overrides,
  });
  return { listIntegrations, getIntegration, ...view };
}

describe("IntegrationsPage", () => {
  it("lists integrations with status, health and last error code, and the tools with their switches", async () => {
    show([
      detail(),
      mcpDetail({
        health: {
          state: "reconnecting",
          lastErrorCode: "connect_timeout",
          circuit: "open",
          inFlightCalls: 2,
          failedAttempts: 3,
        },
        status: "error",
      }),
    ]);
    expect(await screen.findByRole("heading", { name: "Built-in tools" })).toBeTruthy();
    expect(screen.getByText("Working")).toBeTruthy();
    expect(
      screen.getByText(
        /State: reconnecting · circuit open · 2 calls running · last error: connect_timeout/,
      ),
    ).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Current time enabled" })).toBeTruthy();
    expect(screen.getAllByText(/1 of 1 tools on/).length).toBeGreaterThan(0);
  });

  it("an integration the config does not allow has no Turn on button and says why", async () => {
    show([
      detail({
        id: "obsidian",
        kind: "obsidian",
        displayName: "Obsidian",
        enabled: false,
        configEnabled: false,
        status: "not_configured",
        tools: [],
        toolCount: 0,
        enabledToolCount: 0,
      }),
      mcpDetail({
        enabled: false,
        configEnabled: false,
        status: "disabled",
        review: null,
        tools: [],
      }),
    ]);
    await screen.findByRole("heading", { name: "Obsidian" });
    expect(screen.queryByRole("button", { name: /Turn on/ })).toBeNull();
    expect(screen.getByText(/Not set up in the server configuration/)).toBeTruthy();
    expect(screen.getByText(/Only that file can turn it on/)).toBeTruthy();
  });

  it("turns an integration off and reloads from the server, with no optimistic change", async () => {
    let enabled = true;
    const setIntegrationEnabled = vi.fn<ApiClient["setIntegrationEnabled"]>((_id, value) => {
      enabled = value;
      return Promise.resolve({ ok: true });
    });
    const getIntegration = vi.fn<ApiClient["getIntegration"]>(() =>
      Promise.resolve(detail({ enabled, status: enabled ? "ok" : "disabled" })),
    );
    show([detail()], { setIntegrationEnabled, getIntegration });
    fireEvent.click(await screen.findByRole("button", { name: "Turn off: Built-in tools" }));
    expect(setIntegrationEnabled).toHaveBeenCalledWith("native", false);
    expect(await screen.findByRole("button", { name: "Turn on: Built-in tools" })).toBeTruthy();
    expect(screen.getByText("Off")).toBeTruthy();
  });

  it("toggles one tool", async () => {
    const setIntegrationToolEnabled = vi.fn<ApiClient["setIntegrationToolEnabled"]>(() =>
      Promise.resolve({ ok: true }),
    );
    show([detail()], { setIntegrationToolEnabled });
    fireEvent.click(await screen.findByRole("switch", { name: "Current time enabled" }));
    await waitFor(() => {
      expect(setIntegrationToolEnabled).toHaveBeenCalledWith("native", "system.get_time", false);
    });
  });

  it("shows a fixed note for a refused enable and keeps the state", async () => {
    const setIntegrationEnabled = vi.fn<ApiClient["setIntegrationEnabled"]>(() =>
      Promise.reject(apiError("integration_config_disabled", 409)),
    );
    show([detail({ enabled: false, status: "disabled" })], { setIntegrationEnabled });
    fireEvent.click(await screen.findByRole("button", { name: /Turn on/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /configuration file leaves this integration off/,
    );
  });

  it("shows the review banner with names, closed warnings and no description, and the flagged tool needs an explicit confirm", async () => {
    const approveIntegrationPins = vi.fn<ApiClient["approveIntegrationPins"]>(() =>
      Promise.resolve({ outcome: "decided", changed: 1 }),
    );
    show([mcpDetail()], { approveIntegrationPins });
    const group = await screen.findByRole("group", { name: /1 tool waiting for your review/ });
    expect(within(group).getByText(/Warning: tries to override instructions/)).toBeTruthy();
    expect(within(group).queryByText(/Ignore all previous/)).toBeNull();
    fireEvent.click(within(group).getByRole("button", { name: "Approve: helper" }));
    // Nothing is sent before the confirmation.
    expect(approveIntegrationPins).not.toHaveBeenCalled();
    expect(within(group).getByRole("alert").textContent).toMatch(/Approve flagged tool helper/);
    fireEvent.click(within(group).getByRole("button", { name: /Yes, approve helper/ }));
    await waitFor(() => {
      expect(approveIntegrationPins).toHaveBeenCalledWith("mcp.fake", {
        toolListHash: LIST_HASH,
        tools: [{ name: "helper", definitionHash: HELPER_HASH }],
      });
    });
  });

  it("a stale review answer shows the fixed text and reloads the view", async () => {
    const approveIntegrationPins = vi.fn<ApiClient["approveIntegrationPins"]>(() =>
      Promise.reject(apiError("integration_stale_review", 409)),
    );
    const { getIntegration } = show([mcpDetail()], { approveIntegrationPins });
    fireEvent.click(await screen.findByRole("button", { name: "Approve: helper" }));
    fireEvent.click(screen.getByRole("button", { name: /Yes, approve helper/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /tool list changed since you looked/,
    );
    await waitFor(() => {
      expect(getIntegration.mock.calls.length).toBeGreaterThan(1);
    });
  });

  it("rejects a waiting tool with the echoed hashes, and withdraws an approval by name", async () => {
    const rejectIntegrationPins = vi.fn<ApiClient["rejectIntegrationPins"]>(() =>
      Promise.resolve({ outcome: "decided", changed: 1 }),
    );
    const revokeIntegrationPin = vi.fn<ApiClient["revokeIntegrationPin"]>(() =>
      Promise.resolve({ outcome: "decided", changed: 1 }),
    );
    show([mcpDetail()], { rejectIntegrationPins, revokeIntegrationPin });
    fireEvent.click(await screen.findByRole("button", { name: "Reject: helper" }));
    await waitFor(() => {
      expect(rejectIntegrationPins).toHaveBeenCalledWith("mcp.fake", {
        toolListHash: LIST_HASH,
        tools: [{ name: "helper", definitionHash: HELPER_HASH }],
      });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw approval: echo" }));
    await waitFor(() => {
      expect(revokeIntegrationPin).toHaveBeenCalledWith("mcp.fake", "echo");
    });
  });

  it("offers a bulk approve only for several unflagged tools, never covering a flagged one", async () => {
    const approveIntegrationPins = vi.fn<ApiClient["approveIntegrationPins"]>(() =>
      Promise.resolve({ outcome: "decided", changed: 2 }),
    );
    const base = mcpDetail();
    const review = base.review;
    if (review === null) throw new Error("no review");
    show(
      [
        mcpDetail({
          review: {
            ...review,
            tools: [
              {
                name: "a",
                definitionHash: "11".repeat(32),
                status: "needs_review",
                suspiciousCodes: [],
              },
              {
                name: "b",
                definitionHash: "22".repeat(32),
                status: "needs_review",
                suspiciousCodes: [],
              },
              {
                name: "bad",
                definitionHash: "33".repeat(32),
                status: "needs_review",
                suspiciousCodes: ["tool_chaining"],
              },
            ],
          },
        }),
      ],
      { approveIntegrationPins },
    );
    fireEvent.click(await screen.findByRole("button", { name: /Approve all 2 unflagged tools/ }));
    fireEvent.click(screen.getByRole("button", { name: /Yes, approve all 2/ }));
    await waitFor(() => {
      expect(approveIntegrationPins).toHaveBeenCalledWith("mcp.fake", { toolListHash: LIST_HASH });
    });
  });

  it("shows hostile names as plain text: no element is created from them", async () => {
    const hostile = mcpDetail({
      displayName: HOSTILE_TEXT,
      tools: [
        {
          id: "mcp.fake.echo",
          name: HOSTILE_TEXT,
          enabled: true,
          toolEnabled: true,
          risk: "low",
          source: "mcp",
        },
      ],
    });
    const { container } = show([hostile]);
    await screen.findByRole("group", { name: /waiting for your review/ });
    expect(container.querySelector("img, script, a")).toBeNull();
    expect(container.textContent).toContain("<img src=x");
  });

  it("a changed definition hash closes the confirm, and a fresh confirm sends only hashes the user saw", async () => {
    const approveIntegrationPins = vi.fn<ApiClient["approveIntegrationPins"]>(() =>
      Promise.resolve({ outcome: "decided", changed: 1 }),
    );
    const first = mcpDetail();
    const review = first.review;
    if (!review) throw new Error("no review");
    const changed = mcpDetail({
      review: {
        ...review,
        toolListHash: "99".repeat(32),
        tools: review.tools.map((tool) =>
          tool.name === "helper"
            ? {
                ...tool,
                definitionHash: "77".repeat(32),
                suspiciousCodes: ["override_instructions", "data_exfiltration"],
              }
            : tool,
        ),
      },
    });
    let current = first;
    const getIntegration = vi.fn<ApiClient["getIntegration"]>(() => Promise.resolve(current));
    show([first], {
      approveIntegrationPins,
      getIntegration,
      revokeIntegrationPin: () => Promise.resolve({ outcome: "decided", changed: 1 }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Approve: helper" }));
    expect(screen.getByRole("alert").textContent).toContain(HELPER_HASH.slice(0, 8));
    // The server's view changes under the open prompt (another action triggers a reload).
    current = changed;
    fireEvent.click(screen.getByRole("button", { name: "Withdraw approval: echo" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Yes, approve helper/ })).toBeNull();
    });
    expect(approveIntegrationPins).not.toHaveBeenCalled();
    // A fresh confirm now carries the NEW hashes the user can see.
    fireEvent.click(await screen.findByRole("button", { name: "Approve: helper" }));
    expect(screen.getByText(/data exfiltration|send your data/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Yes, approve helper/ }));
    await waitFor(() => {
      expect(approveIntegrationPins).toHaveBeenCalledWith("mcp.fake", {
        toolListHash: "99".repeat(32),
        tools: [{ name: "helper", definitionHash: "77".repeat(32) }],
      });
    });
  });

  it("bulk approve needs a confirm step", async () => {
    const approveIntegrationPins = vi.fn<ApiClient["approveIntegrationPins"]>(() =>
      Promise.resolve({ outcome: "decided", changed: 2 }),
    );
    const base = mcpDetail();
    const review = base.review;
    if (!review) throw new Error("no review");
    show(
      [
        mcpDetail({
          review: {
            ...review,
            tools: [
              {
                name: "a",
                definitionHash: "11".repeat(32),
                status: "needs_review",
                suspiciousCodes: [],
              },
              {
                name: "b",
                definitionHash: "22".repeat(32),
                status: "needs_review",
                suspiciousCodes: [],
              },
            ],
          },
        }),
      ],
      { approveIntegrationPins },
    );
    fireEvent.click(await screen.findByRole("button", { name: /Approve all 2 unflagged tools…/ }));
    expect(approveIntegrationPins).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Yes, approve all 2/ }));
    await waitFor(() => {
      expect(approveIntegrationPins).toHaveBeenCalledWith("mcp.fake", { toolListHash: LIST_HASH });
    });
  });

  it("a failed reload after a change says so, and a failed detail only fails its own card", async () => {
    const setIntegrationToolEnabled = vi.fn<ApiClient["setIntegrationToolEnabled"]>(() =>
      Promise.resolve({ ok: true }),
    );
    const listIntegrations = vi
      .fn<ApiClient["listIntegrations"]>()
      .mockResolvedValueOnce({ items: [summaryOf(detail()), summaryOf(mcpDetail())] })
      .mockRejectedValue(new Error("net"));
    const getIntegration = vi.fn<ApiClient["getIntegration"]>((id) =>
      id === "native" ? Promise.resolve(detail()) : Promise.reject(new Error("x")),
    );
    renderWithApi(<IntegrationsPage />, {
      listIntegrations,
      getIntegration,
      setIntegrationToolEnabled,
    });
    expect(await screen.findByText(/details of this integration could not be loaded/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("switch", { name: "Current time enabled" }));
    expect(await screen.findByText(/Could not refresh the list/)).toBeTruthy();
  });

  it("success goes to a polite status region, not an alert", async () => {
    const setIntegrationToolEnabled = vi.fn<ApiClient["setIntegrationToolEnabled"]>(() =>
      Promise.resolve({ ok: true }),
    );
    show([detail()], { setIntegrationToolEnabled });
    fireEvent.click(await screen.findByRole("switch", { name: "Current time enabled" }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toMatch(/Done/);
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a retry when the list cannot be loaded", async () => {
    const listIntegrations = vi
      .fn<ApiClient["listIntegrations"]>()
      .mockRejectedValueOnce(new Error("net"))
      .mockResolvedValue({ items: [] });
    renderWithApi(<IntegrationsPage />, { listIntegrations });
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(listIntegrations).toHaveBeenCalledTimes(2);
    });
  });
});
