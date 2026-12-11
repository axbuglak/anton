export const TELEGRAM_MAX_TEXT_CHARS = 4096;

// Controls and invisible format characters (bidi overrides, zero-width) can hide or reorder text.
const UNSAFE = /[\p{Cc}\p{Cf}]/gu;

/** Plain text for a Telegram message: no control or format characters except newline and tab. */
export function toPlainText(text: string): string {
  return text.replace(UNSAFE, (char) => (char === "\n" || char === "\t" ? char : ""));
}

export function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function isHighSurrogate(text: string, index: number): boolean {
  const unit = text.charCodeAt(index);
  return unit >= 0xd800 && unit <= 0xdbff;
}

/** A cut position that never lands between the two halves of a surrogate pair. */
function safeCut(text: string, cut: number): number {
  return cut > 0 && cut < text.length && isHighSurrogate(text, cut - 1) ? cut - 1 : cut;
}

const MIN_BREAK_SHARE = 0.5;

/**
 * Splits at most `limit` code units per piece, on a paragraph, line or word boundary when one
 * exists in the second half of the window, else hard (never inside a surrogate pair). The text
 * is plain, so there is no markup to keep balanced. Pieces are never empty.
 */
export function splitMessage(text: string, limit = TELEGRAM_MAX_TEXT_CHARS): string[] {
  if (!Number.isSafeInteger(limit) || limit < 2) throw new Error("limit must be at least 2");
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const floor = Math.floor(limit * MIN_BREAK_SHARE);
    let cut = -1;
    for (const separator of ["\n\n", "\n", " "]) {
      const at = window.lastIndexOf(separator);
      if (at >= floor) {
        cut = at + separator.length;
        break;
      }
    }
    if (cut < 0) cut = safeCut(rest, limit);
    const piece = rest.slice(0, cut).trimEnd();
    if (piece !== "") pieces.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim() !== "") pieces.push(rest);
  return pieces;
}
