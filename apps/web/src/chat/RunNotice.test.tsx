import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatError } from "./chat-types.js";
import { RunNotice, type RunNoticeProps } from "./RunNotice.js";

afterEach(cleanup);

const UNAVAILABLE: ChatError = {
  message: "The model service is not available right now.",
  retryable: true,
  code: "unavailable",
};
const CONNECTION_LOST: ChatError = {
  message: "The connection to Anton was lost.",
  retryable: false,
  code: "connection_lost",
};

function setup(overrides: Partial<RunNoticeProps> = {}) {
  const props: RunNoticeProps = {
    error: null,
    isReconnecting: false,
    canRetry: false,
    onRetry: vi.fn(),
    onReload: vi.fn(),
    ...overrides,
  };
  const view = render(<RunNotice {...props} />);
  return { props, ...view };
}

describe("RunNotice", () => {
  it("renders nothing without an error or reconnecting", () => {
    const { container } = setup();

    expect(container.firstChild).toBeNull();
  });

  it("shows the fixed error text in an alert", () => {
    setup({ error: UNAVAILABLE });

    expect(screen.getByRole("alert").textContent).toContain(UNAVAILABLE.message);
  });

  it("offers Try again with its helper text only when a retry is possible", () => {
    const { props } = setup({ error: UNAVAILABLE, canRetry: true });

    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry.getAttribute("aria-describedby")).not.toBeNull();
    expect(screen.getByText("Sends your message again.")).toBeDefined();
    fireEvent.click(retry);
    expect(props.onRetry).toHaveBeenCalledOnce();
  });

  it("hides Try again when a retry is not possible", () => {
    setup({ error: UNAVAILABLE, canRetry: false });

    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("offers Reload for a lost connection", () => {
    const { props } = setup({ error: CONNECTION_LOST });

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));

    expect(props.onReload).toHaveBeenCalledOnce();
  });

  it("offers only Reload, never Try again, for a lost connection, even if a retry is possible", () => {
    setup({ error: CONNECTION_LOST, canRetry: true });

    expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Sends your message again.")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("treats a reloadable error like a lost connection: Reload only", () => {
    setup({
      error: { message: "Reloading failed.", retryable: false, code: "network", reloadable: true },
      canRetry: true,
    });

    expect(screen.getByRole("button", { name: "Reload" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers Try again but not Reload for an ordinary retryable error", () => {
    setup({ error: UNAVAILABLE, canRetry: true });

    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("has exactly one alert", () => {
    setup({ error: UNAVAILABLE, canRetry: true });

    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("shows Reconnecting… as plain text, not as an alert or a second status region", () => {
    setup({ isReconnecting: true });

    expect(screen.getByText("Reconnecting…")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
