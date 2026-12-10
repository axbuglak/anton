import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolActivityItem } from "./chat-types.js";
import { ToolActivity } from "./ToolActivity.js";

afterEach(cleanup);

function call(overrides: Partial<ToolActivityItem> = {}): ToolActivityItem {
  return {
    key: "call_1",
    toolName: "system.get_time",
    status: "done",
    durationMs: 12,
    argumentsPreview: null,
    resultPreview: null,
    ...overrides,
  };
}

describe("ToolActivity", () => {
  it.each([
    ["running", "Running"],
    ["waiting", "Waiting for your approval"],
    ["done", "Done"],
    ["failed", "Failed"],
    ["rejected", "Not allowed"],
  ] as const)("says %s in words, not by colour alone", (status, label) => {
    render(<ToolActivity calls={[call({ status })]} />);

    expect(
      within(screen.getByRole("list", { name: "Tool activity" })).getByText(label),
    ).toBeTruthy();
  });

  it("shows the name and the duration, and a placeholder for an unknown tool", () => {
    render(
      <ToolActivity calls={[call(), call({ key: "call_2", toolName: null, durationMs: 2500 })]} />,
    );

    expect(screen.getByText("system.get_time")).toBeTruthy();
    expect(screen.getByText("12 ms")).toBeTruthy();
    expect(screen.getByText("Unknown tool")).toBeTruthy();
    expect(screen.getByText("2.5 s")).toBeTruthy();
  });

  it("offers no details while no preview is known", () => {
    const { container } = render(
      <ToolActivity calls={[call({ status: "running", durationMs: null })]} />,
    );

    expect(container.querySelector("details")).toBeNull();
  });

  it("renders untrusted previews as plain text, never as markup or Markdown", () => {
    const hostile =
      '<img src=x onerror="alert(1)"> **bold** [link](https://evil.example) <script>x()</script>';
    const { container } = render(
      <ToolActivity calls={[call({ argumentsPreview: hostile, resultPreview: hostile })]} />,
    );

    const previews = container.querySelectorAll(".tool-activity__preview");
    expect(previews).toHaveLength(2);
    for (const preview of previews) expect(preview.textContent).toBe(hostile);
    expect(container.querySelector("img, script, a, strong")).toBeNull();
    expect(screen.getByText("Result (untrusted data)")).toBeTruthy();
  });

  it("renders nothing for an empty list", () => {
    const { container } = render(<ToolActivity calls={[]} />);

    expect(container.firstChild).toBeNull();
  });
});
