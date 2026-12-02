import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RenameField } from "./RenameField.js";

afterEach(cleanup);

function setup(initialTitle = "Old title") {
  const onFinish = vi.fn();
  render(<RenameField initialTitle={initialTitle} onFinish={onFinish} />);
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Conversation title" });
  return { input, onFinish };
}

function type(input: HTMLInputElement, value: string): void {
  fireEvent.change(input, { target: { value } });
}

describe("RenameField", () => {
  it("is labelled, limited to the title length, focused and selected", () => {
    const { input } = setup();

    expect(input.maxLength).toBe(200);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Old title".length);
  });

  it("commits the trimmed title on Enter and returns focus to the row", () => {
    const { input, onFinish } = setup();

    type(input, "  New title  ");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onFinish).toHaveBeenCalledExactlyOnceWith({ kind: "commit", title: "New title" }, true);
  });

  it("cancels on Escape without letting the shell see the key", () => {
    const { input, onFinish } = setup();

    type(input, "Changed");
    const notPrevented = fireEvent.keyDown(input, { key: "Escape" });

    expect(notPrevented).toBe(false);
    expect(onFinish).toHaveBeenCalledExactlyOnceWith({ kind: "cancel" }, true);
  });

  it("ignores Enter and Escape while an input method is composing", () => {
    const { input, onFinish } = setup();

    type(input, "Changed");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });

    expect(onFinish).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty title", "   "],
    ["an unchanged title", " Old title "],
  ])("cancels silently on Enter with %s", (_name, value) => {
    const { input, onFinish } = setup();

    type(input, value);
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onFinish).toHaveBeenCalledExactlyOnceWith({ kind: "cancel" }, true);
  });

  it("commits a changed title on blur without taking focus back", () => {
    const { input, onFinish } = setup();

    type(input, "Blurred");
    fireEvent.blur(input);

    expect(onFinish).toHaveBeenCalledExactlyOnceWith({ kind: "commit", title: "Blurred" }, false);
  });

  it("cancels on blur when the title is empty or unchanged", () => {
    const { input, onFinish } = setup();

    fireEvent.blur(input);

    expect(onFinish).toHaveBeenCalledExactlyOnceWith({ kind: "cancel" }, false);
  });

  it("finishes only once when Enter is followed by a blur", () => {
    const { input, onFinish } = setup();

    type(input, "Once");
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);

    expect(onFinish).toHaveBeenCalledTimes(1);
  });
});
