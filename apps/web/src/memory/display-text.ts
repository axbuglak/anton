// Everything shown from the vault or from a stored memory goes through here, and then into a React
// text child: never HTML, never Markdown. The server already cleans snippets, but a path, a title
// or a memory text is still data from outside, so this is a second, cheap layer in the client.

const MAX_PATH_CODE_POINTS = 1024;
const MAX_TITLE_CODE_POINTS = 300;
const MAX_SNIPPET_CODE_POINTS = 1000;
const MAX_MEMORY_CODE_POINTS = 1100;
const ELLIPSIS = "…";
const REPLACEMENT = "\uFFFD";

export const DISPLAY_LIMITS = {
  path: MAX_PATH_CODE_POINTS,
  title: MAX_TITLE_CODE_POINTS,
  snippet: MAX_SNIPPET_CODE_POINTS,
  memory: MAX_MEMORY_CODE_POINTS,
} as const;

// Line and tab characters become a space, so a value cannot break the layout into fake rows.
const LAYOUT_CONTROLS = /[\t\n\r\u2028\u2029]/g;

// Text the reviewing person cannot see would undermine the review, so every invisible or format
// character is shown as a visible mark instead of being dropped: controls, bidi and other format
// characters (zero-width, soft hyphen, invisible operators), tag characters, fillers, the blank
// Braille pattern, variation selectors, lone surrogates and private-use characters.
// Kept on purpose, because real text needs them: a joiner or non-joiner BETWEEN letters or emoji
// (Persian, Indic, family emoji) and a text or emoji variation selector right after an emoji.
/* eslint-disable no-misleading-character-class -- the joiner and selector classes are the point */
const DISPLAY_FILTER = new RegExp(
  [
    String.raw`(?<joiner>(?<=[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])[\u200C\u200D](?=[\p{L}\p{Extended_Pictographic}]))`,
    String.raw`(?<selector>(?<=[\p{Extended_Pictographic}#*0-9])[\uFE0E\uFE0F])`,
    String.raw`(?<hidden>[\p{Cc}\p{Cf}\p{Cs}\p{Co}\u034F\u115F\u1160\u3164\uFFA0\u2800\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u{E0000}-\u{E007F}])`,
  ].join("|"),
  "gu",
);
/* eslint-enable no-misleading-character-class */
// A run of stacked combining marks ("Zalgo") is cut to three, so it cannot overflow its line.
const MAX_STACKED_MARKS = 3;
const STACKED_MARKS = new RegExp(String.raw`(\p{M}{${String(MAX_STACKED_MARKS)}})\p{M}+`, "gu");

/** Makes untrusted text safe to show: hidden characters become a visible mark, then cut to `maxCodePoints`. */
export function displayText(text: string, maxCodePoints: number): string {
  // A cheap bound first: a 100k-character line must not be scanned just to be cut.
  const bound = maxCodePoints * 2;
  const cutEarly = text.length > bound;
  const cleaned = (cutEarly ? text.slice(0, bound) : text)
    .replace(LAYOUT_CONTROLS, " ")
    .replace(DISPLAY_FILTER, (match, ...rest: unknown[]) => {
      const groups = rest.at(-1) as { readonly hidden?: string };
      return groups.hidden === undefined ? match : REPLACEMENT;
    })
    .replace(STACKED_MARKS, "$1");
  const codePoints = Array.from(cleaned);
  if (!cutEarly && codePoints.length <= maxCodePoints) return cleaned;
  return `${codePoints.slice(0, maxCodePoints).join("")}${ELLIPSIS}`;
}

/** "2026-03-01T10:20:30.000Z" becomes "2026-03-01 10:20 UTC". Anything else is "unknown time". */
export function formatTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "unknown time";
  return `${new Date(parsed).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
