import { MAX_SEND_TEXT_LENGTH } from "@anton/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer, type ComposerProps } from "./Composer.js";

afterEach(cleanup);

const accepted = (): Promise<{ accepted: boolean }> => Promise.resolve({ accepted: true });

const IDLE_PROPS: ComposerProps = {
  busy: false,
  canSend: true,
  isLoadingHistory: false,
  hasRunError: false,
  isStopping: false,
  onSend: vi.fn(accepted),
  onCancel: vi.fn(),
};

function setup(overrides: Partial<ComposerProps> = {}) {
  const props: ComposerProps = {
    busy: false,
    canSend: true,
    isLoadingHistory: false,
    hasRunError: false,
    isStopping: false,
    onSend: vi.fn(accepted),
    onCancel: vi.fn(),
    ...overrides,
  };
  const view = render(<Composer {...props} />);
  const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  return { props, box, ...view };
}

function type(box: HTMLTextAreaElement, text: string): void {
  fireEvent.change(box, { target: { value: text } });
}

async function pressEnter(
  box: HTMLTextAreaElement,
  init: KeyboardEventInit = {},
): Promise<boolean> {
  let notPrevented = true;
  await act(async () => {
    notPrevented = fireEvent.keyDown(box, { key: "Enter", ...init });
    await Promise.resolve();
  });
  return notPrevented;
}

describe("Composer sending", () => {
  it("sends the trimmed text on Enter, prevents the newline and clears the box", async () => {
    const { box, props } = setup();
    type(box, "  hello  ");

    const notPrevented = await pressEnter(box);

    expect(notPrevented).toBe(false);
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith("hello");
    expect(box.value).toBe("");
  });

  it("sends through the Send button", async () => {
    const { box, props } = setup();
    type(box, "hi");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await Promise.resolve();
    });

    expect(props.onSend).toHaveBeenCalledExactlyOnceWith("hi");
  });

  it("keeps Shift+Enter as a newline: no send, default not prevented", async () => {
    const { box, props } = setup();
    type(box, "hello");

    const notPrevented = await pressEnter(box, { shiftKey: true });

    expect(notPrevented).toBe(true);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it.each([{ altKey: true }, { ctrlKey: true }, { metaKey: true }])(
    "does not send on Enter with %j",
    async (modifier) => {
      const { box, props } = setup();
      type(box, "hello");

      await pressEnter(box, modifier);

      expect(props.onSend).not.toHaveBeenCalled();
    },
  );

  it("ignores the Enter that confirms an input method composition", async () => {
    const { box, props } = setup();
    type(box, "こんにちは");

    await pressEnter(box, { isComposing: true });
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- keyCode 229 is the IME marker under test
    await pressEnter(box, { keyCode: 229 });

    expect(props.onSend).not.toHaveBeenCalled();
    expect(box.value).toBe("こんにちは");
  });

  it("does not send an empty or whitespace-only message and disables Send", async () => {
    const { box, props } = setup();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);

    type(box, "   \n ");
    await pressEnter(box);

    expect(props.onSend).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  });
});

describe("Composer length limit", () => {
  it("shows no counter for a short message", () => {
    const { box } = setup();
    type(box, "short");

    expect(screen.queryByText(/\/ 32,000/)).toBeNull();
  });

  it("shows the counter from 90 percent of the limit", () => {
    const { box } = setup();
    type(box, "a".repeat(MAX_SEND_TEXT_LENGTH * 0.9));

    expect(screen.getByText("28,800 / 32,000")).toBeDefined();
  });

  it("allows exactly the limit and counts the trimmed text", async () => {
    const { box, props } = setup();
    type(box, ` ${"a".repeat(MAX_SEND_TEXT_LENGTH)} `);

    await pressEnter(box);

    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("blocks a message over the limit, explains it and links the box to the explanation", async () => {
    const { box, props } = setup();
    type(box, "a".repeat(MAX_SEND_TEXT_LENGTH + 1));

    await pressEnter(box);

    expect(props.onSend).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(box.hasAttribute("maxlength")).toBe(false);
    const describedBy = box.getAttribute("aria-describedby") ?? "";
    const text = describedBy
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(text).toContain("Too long: 32,001 of 32,000.");
    // The count is UTF-16 units, so the label must not claim "characters".
    expect(text).not.toContain("characters");
  });
});

describe("Composer while a run is active", () => {
  it("keeps the box enabled for drafting but blocks sending and explains why", async () => {
    const { box, props } = setup({ busy: true });
    expect(box.disabled).toBe(false);
    type(box, "next question");

    await pressEnter(box);

    expect(props.onSend).not.toHaveBeenCalled();
    expect(box.value).toBe("next question");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    expect(screen.getByText("The assistant is answering. Press Stop to cancel.")).toBeDefined();
    const hintId = box.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(hintId.split(" ")[0] ?? "")?.textContent).toContain(
      "Press Stop",
    );
  });

  it("shows no Stop button while idle", () => {
    setup();

    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("cancels through the Stop button, which is a separate keyboard-reachable button", () => {
    const { props } = setup({ busy: true });

    const stop = screen.getByRole<HTMLButtonElement>("button", { name: "Stop" });
    expect(stop.type).toBe("button");
    expect(stop.tabIndex).toBe(0);
    fireEvent.click(stop);

    expect(props.onCancel).toHaveBeenCalledOnce();
  });

  it("shows a disabled Stopping state", () => {
    setup({ busy: true, isStopping: true });

    const stopping = screen.getByRole<HTMLButtonElement>("button", { name: "Stopping…" });
    expect(stopping.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("returns focus to the box when the run ends while Stop had focus", () => {
    const props: ComposerProps = {
      ...IDLE_PROPS,
      busy: true,
    };
    const { rerender } = render(<Composer {...props} />);
    screen.getByRole("button", { name: "Stop" }).focus();

    rerender(<Composer {...props} busy={false} />);

    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("does not steal focus from another control when the run ends", () => {
    const props: ComposerProps = {
      ...IDLE_PROPS,
      busy: true,
    };
    const other = document.createElement("button");
    document.body.append(other);
    const { rerender } = render(<Composer {...props} />);
    other.focus();

    rerender(<Composer {...props} busy={false} />);

    expect(document.activeElement).toBe(other);
    other.remove();
  });
});

describe("Composer while the history loads", () => {
  it("blocks submission, explains why and keeps the draft", async () => {
    const { box, props } = setup({ canSend: false, isLoadingHistory: true });
    type(box, "early question");

    await pressEnter(box);
    fireEvent.submit(box.closest("form") as HTMLFormElement);

    expect(props.onSend).not.toHaveBeenCalled();
    expect(box.value).toBe("early question");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
    expect(screen.getByText("Loading conversation…")).toBeDefined();
    expect(screen.queryByText(/Press Stop/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("keeps the box enabled for drafting", () => {
    const { box } = setup({ canSend: false, isLoadingHistory: true });

    expect(box.disabled).toBe(false);
  });

  it("shows the busy hint, not the loading hint, while a run is active", () => {
    setup({ busy: true, canSend: false, isLoadingHistory: true });

    expect(screen.getByText("The assistant is answering. Press Stop to cancel.")).toBeDefined();
    expect(screen.queryByText("Loading conversation…")).toBeNull();
  });

  it("replaces the usual hint while loading and brings it back after", () => {
    const { rerender } = setup({ hint: "Enter sends.", canSend: false, isLoadingHistory: true });
    expect(screen.queryByText("Enter sends.")).toBeNull();

    rerender(<Composer {...IDLE_PROPS} hint="Enter sends." />);

    expect(screen.getByText("Enter sends.")).toBeDefined();
    expect(screen.queryByText("Loading conversation…")).toBeNull();
  });

  it("blocks submission whenever the run says it cannot send, with no hint of its own", async () => {
    const { box, props } = setup({ canSend: false });
    type(box, "x");

    await pressEnter(box);

    expect(props.onSend).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true);
  });

  it("sends once loading is over and the draft typed meanwhile is kept", async () => {
    const { box, props, rerender } = setup({ canSend: false, isLoadingHistory: true });
    type(box, "typed while loading");

    rerender(<Composer {...IDLE_PROPS} onSend={props.onSend} />);
    await pressEnter(box);

    expect(props.onSend).toHaveBeenCalledExactlyOnceWith("typed while loading");
  });
});

describe("Composer focus after an error is cleared", () => {
  function renderWithRecoveryButton(hasRunError: boolean) {
    const props: ComposerProps = { ...IDLE_PROPS, hasRunError };
    const tree = (withButton: boolean, error: boolean) => (
      <>
        <Composer {...props} hasRunError={error} />
        {withButton && <button type="button">Try again</button>}
      </>
    );
    const view = render(tree(true, hasRunError));
    return { view, tree };
  }

  it("moves focus to the box when the button that was pressed disappears with the error", () => {
    const { view, tree } = renderWithRecoveryButton(true);
    screen.getByRole("button", { name: "Try again" }).focus();

    view.rerender(tree(false, false));

    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("does not steal focus from another control when the error clears", () => {
    const { view, tree } = renderWithRecoveryButton(true);
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();

    view.rerender(tree(true, false));

    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("does nothing when an error appears", () => {
    const { view, tree } = renderWithRecoveryButton(false);

    view.rerender(tree(true, true));

    expect(document.activeElement).toBe(document.body);
  });
});

describe("Composer when the send is not accepted", () => {
  function deferredSend() {
    let resolve: (value: { accepted: boolean }) => void = () => undefined;
    const onSend = vi.fn(
      () =>
        new Promise<{ accepted: boolean }>((done) => {
          resolve = done;
        }),
    );
    return {
      onSend,
      resolve: (value: { accepted: boolean }) => {
        resolve(value);
      },
    };
  }

  it("restores the draft and its focus when the send was not accepted", async () => {
    const send = deferredSend();
    const { box } = setup({ onSend: send.onSend });
    type(box, "keep me");
    await pressEnter(box);
    expect(box.value).toBe("");
    screen.getByRole("button", { name: "Send" }).focus();

    await act(async () => {
      send.resolve({ accepted: false });
      await Promise.resolve();
    });

    expect(box.value).toBe("keep me");
    expect(document.activeElement).toBe(box);
  });

  it("does not overwrite what the user typed meanwhile", async () => {
    const send = deferredSend();
    const { box } = setup({ onSend: send.onSend });
    type(box, "first");
    await pressEnter(box);
    type(box, "second");

    await act(async () => {
      send.resolve({ accepted: false });
      await Promise.resolve();
    });

    expect(box.value).toBe("second");
  });

  it("leaves the box empty when the send was accepted", async () => {
    const { box } = setup();
    type(box, "sent");

    await pressEnter(box);

    expect(box.value).toBe("");
  });
});

describe("Composer focus request", () => {
  it("focuses the box when a request arrives and reports it as handled", () => {
    const onFocusHandled = vi.fn();
    const { box, rerender, props } = setup();
    expect(document.activeElement).not.toBe(box);

    rerender(<Composer {...props} focusRequested onFocusHandled={onFocusHandled} />);

    expect(document.activeElement).toBe(box);
    expect(onFocusHandled).toHaveBeenCalledOnce();
  });

  it("serves a request that was already set when the composer mounted", () => {
    const onFocusHandled = vi.fn();
    const { box } = setup({ focusRequested: true, onFocusHandled });

    expect(document.activeElement).toBe(box);
    expect(onFocusHandled).toHaveBeenCalledOnce();
  });

  it("does not take focus without a request", () => {
    const { box } = setup();

    expect(document.activeElement).not.toBe(box);
  });
});
