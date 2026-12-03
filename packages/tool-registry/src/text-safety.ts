// Text the model reads (names, descriptions, keywords, schema strings) must not hide anything.
// `\p{Cc}` (controls), `\p{Cf}` (format: zero width, bidi, tag characters, BOM, soft hyphen),
// `\p{Cs}` (lone surrogates), `\p{Co}` (private use) and `Default_Ignorable_Code_Point`
// (variation selectors, invisible operators) all render as nothing or reorder text.
// The extras are letters or symbols that render blank (U+3164, U+115F, U+1160, U+FFA0 Hangul
// fillers, U+2800 braille blank) and the Unicode line and paragraph separators (U+2028, U+2029).
//
// Emoji sequences use U+200D (joiner) and U+FE0F (variation selector), so they are rejected on
// purpose: descriptions are short instructions for the model, not user-facing prose, and a single
// emoji code point without a joiner still passes.
const HIDDEN_CHARACTER =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\u{3164}\u{115f}\u{1160}\u{ffa0}\u{2800}\u{2028}\u{2029}]/u;
const ALLOWED_CONTROL = /[\t\n]/g;
const VISIBLE_CHARACTER = /[^\s\p{Z}]/u;

/** True when the text contains a character that is invisible or reorders text. Tab and newline are fine. */
export function hasForbiddenCharacter(text: string): boolean {
  return HIDDEN_CHARACTER.test(text.replace(ALLOWED_CONTROL, ""));
}

/** True when at least one character is neither whitespace nor a separator. */
export function hasVisibleCharacter(text: string): boolean {
  return VISIBLE_CHARACTER.test(text);
}

/** Non-empty, visible text without hidden characters. */
export function isSafeVisibleText(text: string): boolean {
  return hasVisibleCharacter(text) && !hasForbiddenCharacter(text);
}
