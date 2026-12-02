/**
 * Characters that take no space or show no mark: whitespace, control characters, the Unicode
 * default-ignorable set (zero-width, bidi controls and marks, variation selectors, Hangul
 * and Khmer fillers, tags) and the blank Braille pattern U+2800. A title made only of these
 * looks empty even though it is not.
 */
const INVISIBLE_CHARACTER = /[\p{White_Space}\p{Cc}\p{Default_Ignorable_Code_Point}⠀]/u;
const INVISIBLE_CHARACTERS = new RegExp(INVISIBLE_CHARACTER.source, "gu");

export function hasVisibleCharacters(text: string): boolean {
  return Array.from(text).some((character) => !INVISIBLE_CHARACTER.test(character));
}

/** Removes every invisible character, spaces included. */
export function stripInvisibleCharacters(text: string): string {
  return text.replace(INVISIBLE_CHARACTERS, "");
}
