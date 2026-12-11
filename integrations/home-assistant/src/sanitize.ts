// Text that Home Assistant supplies (friendly names, states, attribute values) is untrusted. It is
// cleaned and capped here, and the tool pipeline frames the whole result as data on top of that.

const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]/gu;
const ELLIPSIS = "…";

/** A string with hidden characters removed, whitespace collapsed and at most `max` characters. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.normalize("NFC").replace(HIDDEN, " ").replace(/\s+/gu, " ").trim();
  if (cleaned.length <= max) return cleaned;
  let kept = "";
  // By code point, so a surrogate pair is never split.
  for (const point of cleaned) {
    if (kept.length + point.length > max - ELLIPSIS.length) break;
    kept += point;
  }
  return `${kept}${ELLIPSIS}`;
}
