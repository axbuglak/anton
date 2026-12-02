import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createRootOptions } from "./root-options.js";

const SECRET_MESSAGE = "secret-message-from-error";

function Boom(): never {
  throw new TypeError(SECRET_MESSAGE);
}

let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// A real root outside act(): inside act React routes uncaught errors to the test instead of to
// the root's handlers. React's default reports an uncaught error as an error event on window, so
// the events are collected and kept from reaching jsdom's console output.
async function renderThrowing(isDev: boolean): Promise<readonly ErrorEvent[]> {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
  const windowErrors: ErrorEvent[] = [];
  const collectWindowError = (event: ErrorEvent): void => {
    event.preventDefault();
    windowErrors.push(event);
  };
  window.addEventListener("error", collectWindowError);
  const root = createRoot(document.createElement("div"), createRootOptions(isDev));

  root.render(<Boom />);
  // The root renders in a scheduled task, so wait until it has reported the failure.
  await vi.waitFor(() => {
    expect(windowErrors.length + consoleError.mock.calls.length).toBeGreaterThan(0);
  });

  root.unmount();
  window.removeEventListener("error", collectWindowError);
  return windowErrors;
}

function loggedText(): string {
  return JSON.stringify(consoleError.mock.calls.map((call) => call.map(String)));
}

describe("createRootOptions", () => {
  it("leaves React's defaults alone in development", () => {
    expect(createRootOptions(true)).toEqual({});
  });

  it("sets all three error callbacks in production", () => {
    const options = createRootOptions(false);

    expect(options.onCaughtError).toBeTypeOf("function");
    expect(options.onUncaughtError).toBeTypeOf("function");
    expect(options.onRecoverableError).toBeTypeOf("function");
  });

  it("logs only the error name in production for an uncaught render error", async () => {
    const windowErrors = await renderThrowing(false);

    expect(consoleError).toHaveBeenCalledWith("Anton UI error:", "TypeError");
    expect(windowErrors).toEqual([]);
    expect(loggedText()).not.toContain(SECRET_MESSAGE);
    expect(loggedText()).not.toContain("Boom");
  });

  it("logs a fixed name for a thrown non-error value", () => {
    createRootOptions(false).onCaughtError?.("a string with a secret", { componentStack: "" });

    expect(consoleError).toHaveBeenCalledWith("Anton UI error:", "UnknownError");
  });

  it("lets React log the full error in development", async () => {
    const windowErrors = await renderThrowing(true);

    expect(windowErrors.map((event) => String(event.error))).toEqual([
      expect.stringContaining(SECRET_MESSAGE),
    ]);
    expect(consoleError).not.toHaveBeenCalledWith("Anton UI error:", expect.anything());
  });
});
