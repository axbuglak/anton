import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "./AppShell.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Stubs window.matchMedia with a query whose match state a test can flip. */
function stubViewport(narrow: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: narrow,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  vi.stubGlobal("matchMedia", () => query);
  return {
    resize(nextNarrow: boolean) {
      act(() => {
        query.matches = nextNarrow;
        listeners.forEach((listener) => {
          listener();
        });
      });
    },
  };
}

function renderShell() {
  return render(
    <AppShell status={<span>status slot</span>} sidebar={<p>sidebar slot</p>}>
      <p>main slot</p>
    </AppShell>,
  );
}

describe("AppShell", () => {
  it("exposes the landmarks", () => {
    renderShell();

    expect(screen.getByRole("banner")).toBeDefined();
    expect(screen.getByRole("complementary", { name: "Sidebar" })).toBeDefined();
    expect(screen.getByRole("navigation", { name: "Conversations" })).toBeDefined();
    expect(screen.getByRole("main")).toBeDefined();
    expect(screen.getByRole("heading", { level: 1, name: "Anton" })).toBeDefined();
  });

  it("renders the status, sidebar and children slots", () => {
    renderShell();

    expect(screen.getByText("status slot")).toBeDefined();
    expect(screen.getByRole("navigation").textContent).toContain("sidebar slot");
    expect(screen.getByRole("main").textContent).toContain("main slot");
  });

  it("falls back to a sidebar placeholder", () => {
    render(
      <AppShell status={null}>
        <p>main slot</p>
      </AppShell>,
    );

    expect(screen.getByRole("navigation").textContent).toContain("Conversations will appear here");
  });

  it("puts the skip link first in the document and points it at the main landmark", () => {
    const { container } = renderShell();

    const focusable = container.querySelectorAll("a[href], button");
    const skipLink = screen.getByRole("link", { name: "Skip to content" });
    expect(focusable[0]).toBe(skipLink);
    expect(skipLink.getAttribute("href")).toBe(`#${screen.getByRole("main").id}`);
  });

  it("toggles the sidebar with aria-expanded and aria-controls", () => {
    renderShell();
    const toggle = screen.getByRole("button", { name: "Conversations" });
    const sidebar = screen.getByRole("complementary", { name: "Sidebar" });

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(sidebar.id);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(sidebar.getAttribute("data-open")).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Escape from inside the sidebar and returns focus to the toggle", () => {
    renderShell();
    const toggle = screen.getByRole("button", { name: "Conversations" });
    fireEvent.click(toggle);
    const insideSidebar = screen.getByText("sidebar slot");

    fireEvent.keyDown(insideSidebar, { key: "Escape" });

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });

  it("ignores Escape while the sidebar is closed", () => {
    renderShell();
    const main = screen.getByRole("main");
    main.focus();

    fireEvent.keyDown(main, { key: "Escape" });

    expect(document.activeElement).toBe(main);
  });

  it("ignores an Escape that another handler already consumed", () => {
    renderShell();
    const toggle = screen.getByRole("button", { name: "Conversations" });
    fireEvent.click(toggle);
    const insideSidebar = screen.getByText("sidebar slot");
    insideSidebar.addEventListener("keydown", (event) => {
      event.preventDefault();
    });

    fireEvent.keyDown(insideSidebar, { key: "Escape" });

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("ignores Escape while an input method composition is active", () => {
    renderShell();
    const toggle = screen.getByRole("button", { name: "Conversations" });
    fireEvent.click(toggle);

    fireEvent.keyDown(screen.getByText("sidebar slot"), { key: "Escape", isComposing: true });

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  describe("on a narrow screen", () => {
    it("makes main inert only while the sidebar overlay is open", () => {
      stubViewport(true);
      renderShell();
      const main = screen.getByRole("main");
      const toggle = screen.getByRole("button", { name: "Conversations" });
      expect(main.hasAttribute("inert")).toBe(false);

      fireEvent.click(toggle);
      expect(main.hasAttribute("inert")).toBe(true);

      fireEvent.click(toggle);
      expect(main.hasAttribute("inert")).toBe(false);
    });

    it("makes main usable again when Escape closes the overlay", () => {
      stubViewport(true);
      renderShell();
      fireEvent.click(screen.getByRole("button", { name: "Conversations" }));

      fireEvent.keyDown(screen.getByText("sidebar slot"), { key: "Escape" });

      expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
    });
  });

  describe("on a wide screen", () => {
    it("never makes main inert", () => {
      stubViewport(false);
      renderShell();

      fireEvent.click(screen.getByRole("button", { name: "Conversations" }));

      expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
    });
  });

  it("closes the sidebar when the layout becomes wide, so it does not reappear when narrow again", () => {
    const viewport = stubViewport(true);
    renderShell();
    const toggle = screen.getByRole("button", { name: "Conversations" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    viewport.resize(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);

    viewport.resize(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
  });

  describe("sidebar render prop", () => {
    function renderWithControls() {
      return render(
        <AppShell
          status={null}
          sidebar={({ closeSidebar }) => (
            <button type="button" onClick={closeSidebar}>
              pick one
            </button>
          )}
        >
          <p>main slot</p>
        </AppShell>,
      );
    }

    it("renders what the function returns", () => {
      renderWithControls();

      expect(screen.getByRole("button", { name: "pick one" })).toBeDefined();
    });

    it("closes the open drawer through closeSidebar and returns focus to the toggle", () => {
      stubViewport(true);
      renderWithControls();
      const toggle = screen.getByRole("button", { name: "Conversations" });
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");

      fireEvent.click(screen.getByRole("button", { name: "pick one" }));

      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(toggle);
    });

    it("leaves focus alone when the sidebar is already closed (wide layout)", () => {
      stubViewport(false);
      renderWithControls();
      const pick = screen.getByRole("button", { name: "pick one" });
      pick.focus();

      fireEvent.click(pick);

      expect(document.activeElement).toBe(pick);
    });
  });
});
