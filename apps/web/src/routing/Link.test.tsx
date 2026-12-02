import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithRouter } from "../testing/render-with-router.js";
import { Link } from "./Link.js";

const ID = "conv_ABC123def456";

afterEach(cleanup);

/**
 * Clicks and reports whether the app prevented the default action. A bubble-phase document
 * listener runs after React's handler: it records the state and then prevents the default itself,
 * so jsdom never tries to navigate for a click the browser would have handled.
 */
function clickAndReadPrevented(element: Element, init?: MouseEventInit): boolean {
  let appPrevented = false;
  const listener = (event: Event): void => {
    appPrevented = event.defaultPrevented;
    event.preventDefault();
  };
  document.addEventListener("click", listener);
  try {
    fireEvent.click(element, init);
  } finally {
    document.removeEventListener("click", listener);
  }
  return appPrevented;
}

function renderLink(props: { onNavigate?: () => void; target?: string } = {}, basePath = "/") {
  return renderWithRouter(
    <Link to={{ kind: "conversation", id: ID }} aria-current="page" {...props}>
      open chat
    </Link>,
    { basePath, path: basePath },
  );
}

describe("Link", () => {
  it("renders a real anchor with the route href and passes aria props through", () => {
    renderLink();

    const link = screen.getByRole("link", { name: "open chat" });
    expect(link.getAttribute("href")).toBe(`/c/${ID}`);
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  it("includes the base path in the href", () => {
    renderLink({}, "/anton/");

    expect(screen.getByRole("link").getAttribute("href")).toBe(`/anton/c/${ID}`);
  });

  it("navigates in-app on a plain left click and calls onNavigate", () => {
    const onNavigate = vi.fn();
    const { store } = renderLink({ onNavigate });
    const lengthBefore = window.history.length;

    const prevented = clickAndReadPrevented(screen.getByRole("link"), { button: 0 });

    expect(prevented).toBe(true);
    expect(window.location.pathname).toBe(`/c/${ID}`);
    expect(window.history.length).toBe(lengthBefore + 1);
    expect(store.getSnapshot().route).toEqual({ kind: "conversation", id: ID });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["meta", { metaKey: true }],
    ["ctrl", { ctrlKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["middle button", { button: 1 }],
    ["right button", { button: 2 }],
  ])("leaves a %s click to the browser", (_name, init) => {
    const onNavigate = vi.fn();
    renderLink({ onNavigate });

    const prevented = clickAndReadPrevented(screen.getByRole("link"), init);

    expect(prevented).toBe(false);
    expect(window.location.pathname).toBe("/");
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("leaves a link with a target to the browser", () => {
    renderLink({ target: "_blank" });

    const prevented = clickAndReadPrevented(screen.getByRole("link"));

    expect(prevented).toBe(false);
    expect(window.location.pathname).toBe("/");
  });

  it("still navigates for target _self", () => {
    renderLink({ target: "_self" });

    fireEvent.click(screen.getByRole("link"));

    expect(window.location.pathname).toBe(`/c/${ID}`);
  });

  it("does nothing when the click was already default-prevented", () => {
    renderWithRouter(
      <div
        onClickCapture={(event) => {
          event.preventDefault();
        }}
      >
        <Link to={{ kind: "conversation", id: ID }}>open chat</Link>
      </div>,
    );

    clickAndReadPrevented(screen.getByRole("link"));

    expect(window.location.pathname).toBe("/");
  });
});
