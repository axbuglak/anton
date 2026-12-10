import { ApiError } from "@anton/api-client";
import type { AuthStatus, SessionDto } from "@anton/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeApiClient } from "../testing/fake-api-client.js";
import { AuthGate } from "./AuthGate.js";
import { SessionsPage } from "./SessionsPage.js";
import { ApiProvider } from "../app/ApiProvider.js";

const REQUIRED_LOCKED: AuthStatus = { mode: "required", paired: false, authenticated: false };
const REQUIRED_OPEN: AuthStatus = { mode: "required", paired: true, authenticated: true };
const SESSION: SessionDto = {
  id: "ses_ONE",
  kind: "web",
  label: "<b>Mac</b>",
  createdAt: "2026-01-01T00:00:00.000Z",
  lastSeenAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-02-01T00:00:00.000Z",
  current: true,
};
const OTHER: SessionDto = { ...SESSION, id: "ses_TWO", label: "Phone", current: false };

function unauthorized(): ApiError {
  return new ApiError({ code: "unauthorized", status: 401, requestId: "req" });
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AuthGate", () => {
  it("shows the pairing screen when locked, sends the token, never stores it, then opens", async () => {
    const getAuthStatus = vi
      .fn<() => Promise<AuthStatus>>()
      .mockResolvedValueOnce(REQUIRED_LOCKED)
      .mockResolvedValue(REQUIRED_OPEN);
    const pair = vi.fn(() => Promise.resolve({ session: SESSION }));
    const client = createFakeApiClient(undefined, { getAuthStatus, pair });
    render(
      <AuthGate client={client}>
        <p>app open</p>
      </AuthGate>,
    );

    const input = await screen.findByLabelText("Setup token");
    expect(input.getAttribute("type")).toBe("password");
    fireEvent.change(input, { target: { value: "secret-setup-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));

    await screen.findByText("app open");
    expect(pair).toHaveBeenCalledWith({ token: "secret-setup-token" });
    expect(JSON.stringify(Object.entries(window.localStorage))).not.toContain("secret-setup-token");
    expect(JSON.stringify(Object.entries(window.sessionStorage))).not.toContain(
      "secret-setup-token",
    );
  });

  it("shows a fixed message for a refused token and does not loop", async () => {
    const getAuthStatus = vi.fn(() => Promise.resolve(REQUIRED_LOCKED));
    const pair = vi.fn(() => Promise.reject(unauthorized()));
    render(
      <AuthGate client={createFakeApiClient(undefined, { getAuthStatus, pair })}>
        <p>app open</p>
      </AuthGate>,
    );
    fireEvent.change(await screen.findByLabelText("Setup token"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    expect((await screen.findByRole("alert")).textContent).toContain("not accepted");
    expect(getAuthStatus).toHaveBeenCalledTimes(1);
  });

  it("treats a 429 on the status check as needs-pairing, once, with no loop", async () => {
    const getAuthStatus = vi.fn(() =>
      Promise.reject(new ApiError({ code: "too_many_requests", status: 429, requestId: "r" })),
    );
    render(
      <AuthGate client={createFakeApiClient(undefined, { getAuthStatus })}>
        <p>app open</p>
      </AuthGate>,
    );
    await screen.findByLabelText("Setup token");
    expect(getAuthStatus).toHaveBeenCalledTimes(1);
  });

  it("opens without a login screen in localhost-dev", async () => {
    render(
      <AuthGate client={createFakeApiClient()}>
        <p>app open</p>
      </AuthGate>,
    );
    await screen.findByText("app open");
    expect(screen.queryByLabelText("Setup token")).toBeNull();
  });

  it("locks once when a later call answers 401", async () => {
    const getAuthStatus = vi.fn(() => Promise.resolve(REQUIRED_OPEN));
    const listSessions = vi.fn(() => Promise.reject(unauthorized()));
    const client = createFakeApiClient(undefined, { getAuthStatus, listSessions });
    render(
      <AuthGate client={client}>
        <SessionsPage />
      </AuthGate>,
    );
    await screen.findByLabelText("Setup token");
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(getAuthStatus).toHaveBeenCalledTimes(1);
  });
});

describe("SessionsPage", () => {
  it("shows labels as plain text, marks the current session and revokes via the server", async () => {
    const listSessions = vi
      .fn()
      .mockResolvedValueOnce({ items: [SESSION, OTHER] })
      .mockResolvedValue({ items: [SESSION] });
    const revokeSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    const client = createFakeApiClient(undefined, { listSessions, revokeSession });
    const { container } = render(
      <ApiProvider client={client}>
        <SessionsPage />
      </ApiProvider>,
    );
    await screen.findByText("Phone");
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByText("(this session)")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => {
      expect(revokeSession).toHaveBeenCalledWith("ses_TWO");
    });
    await waitFor(() => {
      expect(screen.queryByText("Phone")).toBeNull();
    });
  });

  it("does not remove a row when the server refuses", async () => {
    const listSessions = vi.fn(() => Promise.resolve({ items: [SESSION, OTHER] }));
    const revokeSession = vi.fn(() => Promise.reject(new Error("no")));
    render(
      <ApiProvider client={createFakeApiClient(undefined, { listSessions, revokeSession })}>
        <SessionsPage />
      </ApiProvider>,
    );
    await screen.findByText("Phone");
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await screen.findByRole("alert");
    expect(screen.getByText("Phone")).toBeDefined();
    await act(() => Promise.resolve());
  });
});
