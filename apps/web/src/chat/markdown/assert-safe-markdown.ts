import { assertSafeDom } from "../../testing/assert-safe-dom.js";
import { toSafeHref } from "./safe-url.js";

const NETWORK_CAPABLE_TAGS =
  "img, picture, source, video, audio, iframe, object, embed, link, script";
const REQUIRED_REL = ["noopener", "noreferrer", "nofollow"];

/** assertSafeDom plus the link rules that are specific to this renderer. Test helper only. */
export function assertSafeMarkdownDom(container: Element): void {
  assertSafeDom(container);
  // The only div the renderer makes is its own wrapper.
  if (container.querySelector("div:not(.markdown)") !== null) {
    throw new Error("Rendered a div other than the markdown wrapper");
  }
  if (container.querySelector(NETWORK_CAPABLE_TAGS) !== null) {
    throw new Error("Rendered a network-capable element");
  }
  for (const anchor of Array.from(container.querySelectorAll("a"))) {
    assertSafeAnchor(anchor);
  }
}

function assertSafeAnchor(anchor: HTMLAnchorElement): void {
  const href = anchor.getAttribute("href") ?? "";
  if (toSafeHref(href) !== href) throw new Error(`Unsafe href: ${JSON.stringify(href)}`);
  const rel = (anchor.getAttribute("rel") ?? "").split(" ");
  if (!REQUIRED_REL.every((token) => rel.includes(token))) throw new Error("Missing rel tokens");
  if (anchor.getAttribute("target") !== "_blank") throw new Error("Missing target=_blank");
  if (anchor.getAttribute("referrerpolicy") !== "no-referrer")
    throw new Error("Missing referrerPolicy");
}
