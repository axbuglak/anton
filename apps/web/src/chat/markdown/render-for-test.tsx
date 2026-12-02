import { render } from "@testing-library/react";
import { Markdown } from "./Markdown.js";

/** Renders `text`, runs `inspect` on the DOM, then unmounts. Test helper only. */
export function inspectRendered(text: string, inspect: (container: HTMLElement) => void): void {
  const { container, unmount } = render(<Markdown text={text} />);
  try {
    inspect(container);
  } finally {
    unmount();
  }
}

/** Renders `text` and returns the DOM. Callers rely on the suite's `cleanup` in afterEach. */
export function renderMarkdown(text: string): HTMLElement {
  return render(<Markdown text={text} />).container;
}
