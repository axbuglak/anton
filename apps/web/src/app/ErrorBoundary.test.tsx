import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ConfigError } from "../config/config-error.js";
import { ErrorBoundary } from "./ErrorBoundary.js";

const SECRET_DETAIL = "secret-detail-from-error";

function Boom({ error }: { readonly error: Error }): never {
  throw error;
}

let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ErrorBoundary", () => {
  it("renders children when nothing fails", () => {
    render(
      <ErrorBoundary>
        <p>fine</p>
      </ErrorBoundary>,
    );

    expect(screen.getByText("fine")).toBeDefined();
  });

  it("shows a fixed message and never the error message or stack", () => {
    render(
      <ErrorBoundary>
        <Boom error={new TypeError(SECRET_DETAIL)} />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Something went wrong");
    expect(document.body.textContent).not.toContain(SECRET_DETAIL);
  });

  // React's own dev-mode logging is silenced in production by onCaughtError (main.tsx).
  it("logs only the error name from the boundary", () => {
    render(
      <ErrorBoundary>
        <Boom error={new TypeError(SECRET_DETAIL)} />
      </ErrorBoundary>,
    );

    const ourCalls = consoleError.mock.calls.filter(([first]) => first === "Anton UI error:");
    expect(ourCalls).toEqual([["Anton UI error:", "TypeError"]]);
  });

  it("explains a configuration failure with a fixed message", () => {
    render(
      <ErrorBoundary>
        <Boom error={new ConfigError(`VITE_ANTON_API_BASE_URL ${SECRET_DETAIL}`)} />
      </ErrorBoundary>,
    );

    const text = screen.getByRole("alert").textContent;
    expect(text).toContain("VITE_ANTON_API_BASE_URL");
    expect(text).toContain("same origin");
    expect(document.body.textContent).not.toContain(SECRET_DETAIL);
  });

  it("reloads the page from the Reload button", () => {
    const onReload = vi.fn();
    render(
      <ErrorBoundary onReload={onReload}>
        <Boom error={new Error("x")} />
      </ErrorBoundary>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));

    expect(onReload).toHaveBeenCalledOnce();
  });
});
