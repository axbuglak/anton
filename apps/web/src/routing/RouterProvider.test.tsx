import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithRouter } from "../testing/render-with-router.js";
import { RouterProvider, useNavigate, useRoute } from "./RouterProvider.js";

const ID = "conv_ABC123def456";

afterEach(cleanup);

function Probe() {
  const { route, navigationId } = useRoute();
  const navigate = useNavigate();
  return (
    <div>
      <p data-testid="route">{route.kind === "conversation" ? route.id : route.kind}</p>
      <p data-testid="navigation">{String(navigationId)}</p>
      <button
        type="button"
        onClick={() => {
          navigate({ kind: "conversation", id: ID });
        }}
      >
        open
      </button>
      <button
        type="button"
        onClick={() => {
          navigate({ kind: "home" }, { replace: true });
        }}
      >
        home
      </button>
    </div>
  );
}

describe("RouterProvider", () => {
  it("renders the route of the starting location", () => {
    renderWithRouter(<Probe />, { path: `/c/${ID}` });

    expect(screen.getByTestId("route").textContent).toBe(ID);
    expect(screen.getByTestId("navigation").textContent).toBe("0");
  });

  it("re-renders on navigate and tells push from replace", () => {
    renderWithRouter(<Probe />);

    act(() => {
      screen.getByRole("button", { name: "open" }).click();
    });
    expect(screen.getByTestId("route").textContent).toBe(ID);
    expect(screen.getByTestId("navigation").textContent).toBe("1");

    act(() => {
      screen.getByRole("button", { name: "home" }).click();
    });
    expect(screen.getByTestId("route").textContent).toBe("home");
    expect(screen.getByTestId("navigation").textContent).toBe("1");
  });

  it("follows the browser back button", async () => {
    renderWithRouter(<Probe />);
    act(() => {
      screen.getByRole("button", { name: "open" }).click();
    });

    const popped = new Promise<void>((resolve) => {
      window.addEventListener(
        "popstate",
        () => {
          resolve();
        },
        { once: true },
      );
    });
    await act(async () => {
      window.history.back();
      await popped;
    });

    expect(screen.getByTestId("route").textContent).toBe("home");
    expect(screen.getByTestId("navigation").textContent).toBe("2");
  });

  it("removes its popstate listener on unmount", () => {
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderWithRouter(<Probe />);

    unmount();

    expect(remove.mock.calls.filter(([type]) => type === "popstate")).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("creates a default store over window when none is injected", () => {
    window.history.replaceState(null, "", `/c/${ID}`);

    render(
      <RouterProvider>
        <Probe />
      </RouterProvider>,
    );

    expect(screen.getByTestId("route").textContent).toBe(ID);
  });

  it("throws a clear error when a hook is used outside the provider", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(() => render(<Probe />)).toThrow("inside <RouterProvider>");
    vi.restoreAllMocks();
  });
});
