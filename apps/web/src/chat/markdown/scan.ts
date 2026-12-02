/** Small character helpers shared by the block and inline scanners. All are O(1) or linear. */

const ASCII_PUNCTUATION = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");
const WHITESPACE = /\s/u;
const ALPHANUMERIC = /[\p{L}\p{N}]/u;

export function isAsciiPunctuation(character: string): boolean {
  return ASCII_PUNCTUATION.has(character);
}

/** True for the empty string too, so the edges of a text count as whitespace. */
export function isWhitespace(character: string): boolean {
  return character === "" || WHITESPACE.test(character);
}

export function isAlphanumeric(character: string): boolean {
  return ALPHANUMERIC.test(character);
}

/** Length of the run of `character` that starts at `from` and stops at `end`. */
export function runLength(text: string, from: number, end: number, character: string): number {
  let index = from;
  while (index < end && text.charAt(index) === character) index++;
  return index - from;
}
