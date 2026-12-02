/** Longest derived title in code points, so a sidebar row stays readable. */
export const MAX_DERIVED_TITLE_CODE_POINTS = 60;

const ELLIPSIS = "…";
// Matches what `normalizeTitle` (domain) rejects. Whitespace runs, which include U+2028 and
// U+2029, and the control characters become one space, so words never merge.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const SPACE_LIKE_RUN = /[\s\u0000-\u001F\u007F]+/g;
// Invisible characters make a title look empty or spoof its direction. Default_Ignorable covers
// the zero width and bidi controls, the joiners, the Hangul fillers and variation selectors;
// the braille blank is not in that class but renders as blank space too.
const INVISIBLE_CHARACTERS = /[\p{Default_Ignorable_Code_Point}\u2800]/gu;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Turns the first user message into a conversation title: one line, at most
 * MAX_DERIVED_TITLE_CODE_POINTS code points, with an ellipsis when cut. Returns null when
 * no visible character is left. The result always passes the domain title rules (200 UTF-16 units,
 * no control characters or lone surrogates), so renaming with it cannot throw.
 */
export function deriveConversationTitle(text: string): string | null {
  const singleLine = text
    .replace(LONE_SURROGATE, "")
    .replace(INVISIBLE_CHARACTERS, "")
    .replace(SPACE_LIKE_RUN, " ")
    .trim();
  if (singleLine === "") {
    return null;
  }
  // Array.from walks code points, so a surrogate pair is never split.
  const codePoints = Array.from(singleLine);
  if (codePoints.length <= MAX_DERIVED_TITLE_CODE_POINTS) {
    return singleLine;
  }
  const cut = codePoints.slice(0, MAX_DERIVED_TITLE_CODE_POINTS).join("").trimEnd();
  return `${cut}${ELLIPSIS}`;
}
