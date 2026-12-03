// The one place that escapes untrusted text for a frame (ADR-0022). Tool results and retrieved
// items share it, so the security-critical code exists once.

// Escaped as \uXXXX: tag characters and delimiters, controls, and format characters such as
// bidi overrides and zero-width joiners. Separators U+2028/2029 are in the class so a payload is
// one line for every consumer. Braced escapes keep this source free of raw separator characters.
const ALWAYS_ESCAPED = /^[<>&\u{2028}\u{2029}]$/u;
const CONTROL_OR_FORMAT = /^[\p{Cc}\p{Cf}]$/u;
const FIRST_ASTRAL_CODE_POINT = 0x10000;
const SURROGATE_RANGE_START = 0xd800;
const SURROGATE_RANGE_END = 0xdfff;
const LOW_SURROGATE_START = 0xdc00;
const HEX_RADIX = 16;
const UNIT_HEX_DIGITS = 4;
const SURROGATE_PAYLOAD_BITS = 10;
const SURROGATE_PAYLOAD_MASK = 0x3ff;

function escapeUnit(unit: number): string {
  return `\\u${unit.toString(HEX_RADIX).padStart(UNIT_HEX_DIGITS, "0")}`;
}

function escapeCodePoint(codePoint: number): string {
  if (codePoint < FIRST_ASTRAL_CODE_POINT) return escapeUnit(codePoint);
  const offset = codePoint - FIRST_ASTRAL_CODE_POINT;
  const high = SURROGATE_RANGE_START + (offset >> SURROGATE_PAYLOAD_BITS);
  const low = LOW_SURROGATE_START + (offset & SURROGATE_PAYLOAD_MASK);
  return escapeUnit(high) + escapeUnit(low);
}

function mustEscape(character: string, codePoint: number): boolean {
  if (codePoint >= SURROGATE_RANGE_START && codePoint <= SURROGATE_RANGE_END) return true; // lone
  return ALWAYS_ESCAPED.test(character) || CONTROL_OR_FORMAT.test(character);
}

/** One atomic unit of the escaped payload: a plain character or a whole escape sequence. */
function escapedToken(character: string): string {
  const codePoint = character.codePointAt(0) ?? 0;
  return mustEscape(character, codePoint) ? escapeCodePoint(codePoint) : character;
}

// JSON.stringify's own escapes (`\n`, `\"`, `\\`, `\u0007`) are one unit each, so a cut never
// leaves a dangling backslash. Scanning left to right keeps `\\` + `u0041` apart from `\u0041`.
const SERIALIZED_UNIT = /\\(?:u[0-9a-fA-F]{4}|[^])|[^]/gu;

/**
 * Turns serialized JSON into text that cannot hold a tag or an invisible character. Inside a
 * JSON string literal each `\uXXXX` decodes to the same character, so the payload still parses
 * to the original value.
 */
export function escapeForFrame(serialized: string): string {
  let escaped = "";
  // Iterating by code point keeps a valid surrogate pair together and yields a lone one alone.
  for (const character of serialized) escaped += escapedToken(character);
  return escaped;
}

export interface EscapedPayload {
  /** The escaped text, at most `maxChars` long. */
  readonly text: string;
  readonly truncated: boolean;
  /** Length of the complete escaped payload, whether or not it was cut. */
  readonly totalChars: number;
}

/**
 * Escapes `serialized` and keeps at most `maxChars` characters of the RESULT. The cut falls on a
 * token boundary. These are never split: an escape sequence (backslash, u, four hex digits), the two-escape pair of
 * an astral character, a JSON escape such as `\n`, and a plain surrogate pair. Expansion (up to
 * 12x) is therefore counted, so the cap bounds what the model reads. The counts are in characters
 * of the ESCAPED payload.
 */
export function escapeWithinLimit(serialized: string, maxChars: number): EscapedPayload {
  const limit = Math.max(0, Math.floor(maxChars));
  let text = "";
  let totalChars = 0;
  let cutAt: number | undefined;
  for (const [unit] of serialized.matchAll(SERIALIZED_UNIT)) {
    // A multi-character unit is a JSON escape: it matches no escape class, so it passes through whole.
    const token = escapedToken(unit);
    if (cutAt === undefined && totalChars + token.length > limit) cutAt = text.length;
    if (cutAt === undefined) text += token;
    totalChars += token.length;
  }
  return { text, truncated: cutAt !== undefined, totalChars };
}
