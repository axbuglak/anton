import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveToast, ToastRequest, UseToastsResult } from "./toast-types.js";
import { ToastRegion } from "./ToastRegion.js";
import { useToasts } from "./use-toasts.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function toast(overrides: Partial<ActiveToast> = {}): ActiveToast {
  return { id: 1, kind: "info", message: "Archived", durationMs: 6000, ...overrides };
}

function fakeToasts(current: ActiveToast | null): UseToastsResult {
  return {
    current,
    controller: { show: vi.fn() },
    dismiss: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  };
}

function liveRegion(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>("[aria-live]");
  if (element === null) throw new Error("no live region");
  return element;
}

function visibleToast(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(".toast");
}

describe("ToastRegion markup", () => {
  it("renders an empty polite atomic live region and no toast when there is none", () => {
    const { container } = render(<ToastRegion toasts={fakeToasts(null)} />);
    const region = liveRegion(container);
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.getAttribute("aria-atomic")).toBe("true");
    expect(region.hasAttribute("role")).toBe(false);
    expect(region.textContent).toBe("");
    expect(visibleToast(container)).toBeNull();
  });

  it("puts the current message in the live region and in the visible toast", () => {
    const { container } = render(<ToastRegion toasts={fakeToasts(toast())} />);
    expect(liveRegion(container).textContent).toBe("Archived");
    expect(visibleToast(container)?.textContent).toContain("Archived");
  });

  it("uses no status or alert role anywhere", () => {
    const { container } = render(
      <ToastRegion
        toasts={fakeToasts(toast({ kind: "error", action: { label: "Undo", run: vi.fn() } }))}
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.querySelector("[role=status], [role=alert]")).toBeNull();
  });

  it("marks the kind and labels errors for screen readers without relying on colour", () => {
    const { container, rerender } = render(
      <ToastRegion toasts={fakeToasts(toast({ kind: "error", message: "Could not archive" }))} />,
    );
    const element = visibleToast(container);
    expect(element?.getAttribute("data-kind")).toBe("error");
    expect(element?.querySelector(".visually-hidden")?.textContent).toBe("Error: ");
    rerender(<ToastRegion toasts={fakeToasts(toast())} />);
    expect(visibleToast(container)?.getAttribute("data-kind")).toBe("info");
    expect(visibleToast(container)?.textContent).not.toContain("Error");
  });

  it("renders the message as text, never as markup", () => {
    const { container } = render(
      <ToastRegion toasts={fakeToasts(toast({ message: "<img src=x onerror=alert(1)>" }))} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(visibleToast(container)?.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("has a dismiss button with an accessible name", () => {
    const toasts = fakeToasts(toast());
    render(<ToastRegion toasts={toasts} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    expect(toasts.dismiss).toHaveBeenCalledTimes(1);
  });

  it("renders the action with the data-toast-action contract, runs it, then dismisses", () => {
    const order: string[] = [];
    const toasts = fakeToasts(toast({ action: { label: "Undo", run: () => order.push("run") } }));
    vi.mocked(toasts.dismiss).mockImplementation(() => order.push("dismiss"));
    const { container } = render(<ToastRegion toasts={toasts} />);
    const action = container.querySelector("[data-toast-action]");
    expect(action).toBe(screen.getByRole("button", { name: "Undo" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(order).toEqual(["run", "dismiss"]);
  });

  it("still dismisses when the action throws", () => {
    const toasts = fakeToasts(
      toast({
        action: {
          label: "Undo",
          run: () => {
            throw new Error("boom");
          },
        },
      }),
    );
    render(<ToastRegion toasts={toasts} />);
    const button = screen.getByRole("button", { name: "Undo" });
    // React reports the handler error on window. jsdom prints it: keep the output quiet.
    const onError = vi.fn((event: ErrorEvent) => {
      event.preventDefault();
    });
    window.addEventListener("error", onError);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fireEvent.click(button);
    window.removeEventListener("error", onError);
    expect(toasts.dismiss).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("renders no action button when the toast has none", () => {
    const { container } = render(<ToastRegion toasts={fakeToasts(toast())} />);
    expect(container.querySelector("[data-toast-action]")).toBeNull();
  });
});

describe("ToastRegion announcement", () => {
  it("announces the Error prefix and that an action is available", () => {
    const { container, rerender } = render(
      <ToastRegion toasts={fakeToasts(toast({ kind: "error", message: "Could not archive" }))} />,
    );
    expect(liveRegion(container).textContent).toBe("Error: Could not archive");
    rerender(
      <ToastRegion
        toasts={fakeToasts(toast({ action: { label: "Undo", run: vi.fn() }, message: "Archived" }))}
      />,
    );
    expect(liveRegion(container).textContent).toBe("Archived. Undo available");
  });

  it("replaces the announced text node for a new toast with the same message", () => {
    const { container, rerender } = render(<ToastRegion toasts={fakeToasts(toast({ id: 1 }))} />);
    const first = liveRegion(container).firstElementChild;
    rerender(<ToastRegion toasts={fakeToasts(toast({ id: 2 }))} />);
    const second = liveRegion(container).firstElementChild;
    expect(second?.textContent).toBe("Archived");
    expect(second).not.toBe(first);
  });

  it("keeps the same text node while the same toast re-renders", () => {
    const { container, rerender } = render(<ToastRegion toasts={fakeToasts(toast({ id: 1 }))} />);
    const first = liveRegion(container).firstElementChild;
    rerender(<ToastRegion toasts={fakeToasts(toast({ id: 1 }))} />);
    expect(liveRegion(container).firstElementChild).toBe(first);
  });

  it("mutates the live region again for two identical messages in a row", () => {
    const mutations: number[] = [];
    const { container, rerender } = render(<ToastRegion toasts={fakeToasts(toast({ id: 1 }))} />);
    const observer = new MutationObserver((records) => mutations.push(records.length));
    observer.observe(liveRegion(container), {
      childList: true,
      subtree: true,
      characterData: true,
    });
    rerender(<ToastRegion toasts={fakeToasts(toast({ id: 2 }))} />);
    const records = observer.takeRecords();
    observer.disconnect();
    expect(records.length).toBeGreaterThan(0);
  });

  it("marks the toast and its action with the toast id", () => {
    const { container } = render(
      <ToastRegion
        toasts={fakeToasts(toast({ id: 7, action: { label: "Undo", run: vi.fn() } }))}
      />,
    );
    expect(visibleToast(container)?.getAttribute("data-toast-id")).toBe("7");
    const action = container.querySelector("[data-toast-action]");
    expect(action?.getAttribute("data-toast-id")).toBe("7");
  });
});

describe("ToastRegion focus restore", () => {
  function setup(request: Partial<ActiveToast> = {}) {
    const toasts = fakeToasts(toast({ action: { label: "Undo", run: vi.fn() }, ...request }));
    const view = render(
      <>
        <button type="button">before</button>
        <ToastRegion toasts={toasts} />
      </>,
    );
    const rerenderWithout = () => {
      view.rerender(
        <>
          <button type="button">before</button>
          <ToastRegion toasts={fakeToasts(null)} />
        </>,
      );
    };
    return { toasts, rerenderWithout };
  }

  it("returns focus to the element that had it before it moved into the toast", () => {
    const { rerenderWithout } = setup();
    const before = screen.getByRole("button", { name: "before" });
    before.focus();
    screen.getByRole("button", { name: "Undo" }).focus();

    rerenderWithout();

    expect(document.activeElement).toBe(before);
  });

  it("prefers restoreFocusTo over the previous element", () => {
    const target = document.createElement("button");
    document.body.append(target);
    const { rerenderWithout } = setup({ restoreFocusTo: () => target });
    screen.getByRole("button", { name: "before" }).focus();
    screen.getByRole("button", { name: "Undo" }).focus();

    rerenderWithout();

    expect(document.activeElement).toBe(target);
    target.remove();
  });

  it("falls back to the previous element when restoreFocusTo has nothing", () => {
    const { rerenderWithout } = setup({ restoreFocusTo: () => null });
    const before = screen.getByRole("button", { name: "before" });
    before.focus();
    screen.getByRole("button", { name: "Undo" }).focus();

    rerenderWithout();

    expect(document.activeElement).toBe(before);
  });

  it("uses restoreFocusTo when focus was moved programmatically with no previous element", () => {
    const target = document.createElement("button");
    document.body.append(target);
    const { rerenderWithout } = setup({ restoreFocusTo: () => target });
    (document.activeElement as HTMLElement | null)?.blur();
    screen.getByRole("button", { name: "Undo" }).focus();

    rerenderWithout();

    expect(document.activeElement).toBe(target);
    target.remove();
  });

  it("does not steal focus when the person moved elsewhere", () => {
    const { rerenderWithout } = setup();
    const before = screen.getByRole("button", { name: "before" });
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    before.focus();
    screen.getByRole("button", { name: "Undo" }).focus();
    elsewhere.focus();

    rerenderWithout();

    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("does not move focus when it never entered the toast", () => {
    const { rerenderWithout } = setup();
    const before = screen.getByRole("button", { name: "before" });
    before.focus();

    rerenderWithout();

    expect(document.activeElement).toBe(before);
  });

  it("does not restore to an element that left the page", () => {
    const { rerenderWithout } = setup();
    const gone = document.createElement("button");
    document.body.append(gone);
    gone.focus();
    screen.getByRole("button", { name: "Undo" }).focus();
    gone.remove();

    rerenderWithout();

    expect(document.activeElement).toBe(document.body);
  });

  it("restores focus after Undo with the real queue", () => {
    function Page() {
      const toasts = useToasts();
      return (
        <>
          <button
            type="button"
            onClick={() => {
              toasts.controller.show({
                kind: "info",
                message: "Archived",
                action: { label: "Undo", run: vi.fn() },
              });
            }}
          >
            raise
          </button>
          <ToastRegion toasts={toasts} />
        </>
      );
    }
    render(<Page />);
    const raise = screen.getByRole("button", { name: "raise" });
    raise.focus();
    fireEvent.click(raise);
    screen.getByRole("button", { name: "Undo" }).focus();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));

    expect(document.activeElement).toBe(raise);
  });

  it("restores focus after Escape and after Dismiss", () => {
    const { toasts } = setup();
    expect(toasts.dismiss).toBeDefined();
    function Page({ open }: { readonly open: boolean }) {
      const state = useToasts();
      return (
        <>
          <button
            type="button"
            onClick={() => {
              state.controller.show({ kind: "info", message: "Hello" });
            }}
          >
            raise
          </button>
          {open ? <ToastRegion toasts={state} /> : null}
        </>
      );
    }
    cleanup();
    render(<Page open />);
    const raise = screen.getByRole("button", { name: "raise" });
    for (const close of ["escape", "dismiss"]) {
      raise.focus();
      fireEvent.click(raise);
      const dismiss = screen.getByRole("button", { name: "Dismiss notification" });
      dismiss.focus();
      if (close === "escape") fireEvent.keyDown(dismiss, { key: "Escape" });
      else fireEvent.click(dismiss);
      expect(document.activeElement).toBe(raise);
    }
  });
});

describe("ToastRegion pausing", () => {
  function setup() {
    const toasts = fakeToasts(toast({ action: { label: "Undo", run: vi.fn() } }));
    const { container } = render(<ToastRegion toasts={toasts} />);
    const element = visibleToast(container) as HTMLElement;
    return { toasts, element, container };
  }

  it("pauses on hover and resumes when the pointer leaves", () => {
    const { toasts, element } = setup();
    fireEvent.pointerEnter(element);
    expect(toasts.pause).toHaveBeenCalledTimes(1);
    fireEvent.pointerLeave(element);
    expect(toasts.resume).toHaveBeenCalledTimes(1);
  });

  it("pauses while focus is inside and resumes when it leaves the toast", () => {
    const { toasts } = setup();
    const undo = screen.getByRole("button", { name: "Undo" });
    const dismiss = screen.getByRole("button", { name: "Dismiss notification" });
    fireEvent.focusIn(undo);
    expect(toasts.pause).toHaveBeenCalledTimes(1);
    fireEvent.focusOut(undo, { relatedTarget: dismiss });
    expect(toasts.resume).not.toHaveBeenCalled();
    fireEvent.focusOut(dismiss, { relatedTarget: document.body });
    expect(toasts.resume).toHaveBeenCalledTimes(1);
  });

  it("keeps paused while the pointer is away but focus is still inside", () => {
    const { toasts, element } = setup();
    const undo = screen.getByRole("button", { name: "Undo" });
    fireEvent.pointerEnter(element);
    fireEvent.focusIn(undo);
    fireEvent.pointerLeave(element);
    expect(toasts.resume).not.toHaveBeenCalled();
    fireEvent.focusOut(undo, { relatedTarget: null });
    expect(toasts.resume).toHaveBeenCalledTimes(1);
  });
});

describe("ToastRegion Escape", () => {
  it("dismisses on Escape only when focus is inside the toast", () => {
    const toasts = fakeToasts(toast({ action: { label: "Undo", run: vi.fn() } }));
    render(
      <>
        <button type="button">outside</button>
        <ToastRegion toasts={toasts} />
      </>,
    );
    const outside = screen.getByRole("button", { name: "outside" });
    outside.focus();
    fireEvent.keyDown(outside, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(toasts.dismiss).not.toHaveBeenCalled();

    const undo = screen.getByRole("button", { name: "Undo" });
    undo.focus();
    fireEvent.keyDown(undo, { key: "Escape" });
    expect(toasts.dismiss).toHaveBeenCalledTimes(1);
  });

  it("ignores other keys and an Escape that something else already handled", () => {
    const toasts = fakeToasts(toast());
    render(<ToastRegion toasts={toasts} />);
    const dismiss = screen.getByRole("button", { name: "Dismiss notification" });
    dismiss.focus();
    fireEvent.keyDown(dismiss, { key: "Enter" });
    const handled = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    handled.preventDefault();
    dismiss.dispatchEvent(handled);
    expect(toasts.dismiss).not.toHaveBeenCalled();
  });

  it("listens on the document only while a toast is visible", () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const keydownCalls = (spy: typeof add) => spy.mock.calls.filter(([type]) => type === "keydown");
    const { rerender, unmount } = render(<ToastRegion toasts={fakeToasts(null)} />);
    expect(keydownCalls(add)).toHaveLength(0);

    rerender(<ToastRegion toasts={fakeToasts(toast())} />);
    expect(keydownCalls(add)).toHaveLength(1);

    rerender(<ToastRegion toasts={fakeToasts(null)} />);
    expect(keydownCalls(remove)).toHaveLength(1);

    rerender(<ToastRegion toasts={fakeToasts(toast({ id: 2 }))} />);
    unmount();
    expect(keydownCalls(add)).toHaveLength(2);
    expect(keydownCalls(remove)).toHaveLength(2);
    expect(keydownCalls(remove)[0]?.[1]).toBe(keydownCalls(add)[0]?.[1]);
  });
});

function Harness({ requests }: { readonly requests: readonly ToastRequest[] }) {
  const toasts = useToasts();
  return (
    <>
      <button
        type="button"
        onClick={() => {
          for (const request of requests) toasts.controller.show(request);
        }}
      >
        raise
      </button>
      <ToastRegion toasts={toasts} />
    </>
  );
}

describe("ToastRegion with useToasts", () => {
  const REQUESTS: readonly ToastRequest[] = [
    { kind: "info", message: "first" },
    { kind: "error", message: "second" },
  ];

  function mount(strict = false) {
    const tree = <Harness requests={REQUESTS} />;
    const view = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
    fireEvent.click(screen.getByRole("button", { name: "raise" }));
    return view;
  }

  it("shows each toast in the live region in order and clears it at the end", () => {
    const { container } = mount();
    expect(liveRegion(container).textContent).toBe("first");
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(liveRegion(container).textContent).toBe("Error: second");
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(liveRegion(container).textContent).toBe("");
    expect(visibleToast(container)).toBeNull();
  });

  it("keeps the live region element across toasts", () => {
    const { container } = mount();
    const region = liveRegion(container);
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(liveRegion(container)).toBe(region);
  });

  it("holds the toast while hovered and closes it after the remaining time", () => {
    const { container } = mount();
    const element = visibleToast(container) as HTMLElement;
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    fireEvent.pointerEnter(element);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(liveRegion(container).textContent).toBe("first");
    fireEvent.pointerLeave(element);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(liveRegion(container).textContent).toBe("Error: second");
  });

  it("shows the next toast after Dismiss and leaves nothing behind when unmounted", () => {
    const { container, unmount } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
    expect(liveRegion(container).textContent).toBe("Error: second");
    expect(visibleToast(container)?.getAttribute("data-kind")).toBe("error");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("works in StrictMode and has no status role", () => {
    const { container } = mount(true);
    expect(liveRegion(container).textContent).toBe("first");
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelectorAll(".toast")).toHaveLength(1);
  });
});
