import { destinationOf } from "./safe-url.js";
import type { Inline } from "./types.js";

/** The text a reader sees for a label: formatting removed, line breaks as spaces. */
export function flattenLabel(inlines: readonly Inline[]): string {
  return inlines
    .map((inline) => {
      switch (inline.type) {
        case "text":
        case "code":
          return inline.text;
        case "br":
          return " ";
        case "strong":
        case "em":
        case "link":
          return flattenLabel(inline.children);
      }
    })
    .join("");
}

// Scheme and host (with userinfo, if any, so "good.com@evil.com" never reads as "good.com").
const LABEL_HOST = /^(?:https?:\/\/)?([^/?#]*)/i;

/**
 * The real destination to print after the label, or null when the label already names exactly
 * that destination. The label is attacker text: "[https://good.com](https://evil.com)" must not
 * read as a link to good.com, so the host is shown unless the label's own host is the real one.
 */
export function visibleDestination(label: readonly Inline[], href: string): string | null {
  const destination = destinationOf(href);
  if (destination === null) return null;
  const text = flattenLabel(label).trim().toLowerCase();
  if (text === destination.toLowerCase()) return null;
  if (LABEL_HOST.exec(text)?.[1] === destination.toLowerCase()) return null;
  return destination;
}
