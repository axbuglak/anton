import { MAX_USER_TEXT_LENGTH } from "./chat-limits.js";
import { SendMessageError } from "./chat-errors.js";

// Allowed characters are removed first so the pattern below catches everything else. ZWNJ and ZWJ
// stay because emoji sequences and several scripts (Persian, Indic) need them.
const ALLOWED_CHARACTERS = /[\n\r\t\u200C\u200D]/g;
// Controls (`\p{Cc}`: C0, DEL, C1, NUL) and invisible format characters (`\p{Cf}`: bidi overrides,
// zero-width space, BOM, ...) can hide or reorder text. The tag block can smuggle invisible text to
// a model.
const DISALLOWED_CHARACTER = /[\p{Cc}\p{Cf}\u{E0000}-\u{E007F}]/u;
// Without the `u` flag the regex sees code units, so a surrogate not paired with its partner matches.
// SQLite would store such a unit as U+FFFD, silently changing the text.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Returns the trimmed text, or throws `SendMessageError("invalid_text")`. Valid: a string whose
 * trimmed length is 1..MAX_USER_TEXT_LENGTH (counted in UTF-16 code units, like `String.length`),
 * with no C0 control except \n \r \t, no DEL, no C1 control, no format character (Cf) except ZWNJ
 * and ZWJ, no tag character, no lone surrogate. U+2028 and U+2029 are plain text and allowed.
 */
export function validateUserText(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SendMessageError("invalid_text");
  }
  const text = raw.trim();
  if (text.length === 0 || text.length > MAX_USER_TEXT_LENGTH) {
    throw new SendMessageError("invalid_text");
  }
  if (
    DISALLOWED_CHARACTER.test(text.replace(ALLOWED_CHARACTERS, "")) ||
    LONE_SURROGATE.test(text)
  ) {
    throw new SendMessageError("invalid_text");
  }
  return text;
}
