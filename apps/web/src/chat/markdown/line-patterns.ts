import { runLength } from "./scan.js";

/**
 * Per-line tests for block starts. Each one is a simple anchored scan with an early exit, never a
 * regex with nested quantifiers, so a hostile line cannot cost more than its own length.
 */

const TAB_WIDTH = 4;
const MIN_FENCE_LENGTH = 3;
const MAX_HEADING_HASHES = 6;
const MIN_THEMATIC_BREAK_MARKERS = 3;
const MAX_ORDERED_MARKER_DIGITS = 9;
const LANGUAGE_PATTERN = /^[A-Za-z0-9_+#.-]{1,32}$/;
const FIRST_WORD = /^\S+/;
const NON_BLANK = /\S/;
const UNORDERED_MARKERS: ReadonlySet<string> = new Set(["-", "*", "+"]);
const THEMATIC_BREAK_MARKERS: ReadonlySet<string> = new Set(["-", "*", "_"]);

export function isBlank(line: string): boolean {
  return !NON_BLANK.test(line);
}

interface Indent {
  readonly columns: number;
  /** Index of the first character after the indent. */
  readonly length: number;
}

export function leadingIndent(line: string): Indent {
  let columns = 0;
  let length = 0;
  while (length < line.length) {
    const character = line.charAt(length);
    if (character === " ") columns += 1;
    else if (character === "\t") columns += TAB_WIDTH;
    else break;
    length++;
  }
  return { columns, length };
}

/** Removes up to `columns` columns of leading whitespace. */
export function stripIndent(line: string, columns: number): string {
  let removed = 0;
  let length = 0;
  while (length < line.length && removed < columns) {
    const character = line.charAt(length);
    if (character === " ") removed += 1;
    else if (character === "\t") removed += TAB_WIDTH;
    else break;
    length++;
  }
  return line.slice(length);
}

export interface FenceOpening {
  readonly character: "`" | "~";
  readonly length: number;
  readonly indent: number;
  readonly language: string | null;
}

export function matchFenceOpening(line: string): FenceOpening | null {
  const { columns, length: offset } = leadingIndent(line);
  const character = line.charAt(offset);
  if (character !== "`" && character !== "~") return null;
  const length = runLength(line, offset, line.length, character);
  if (length < MIN_FENCE_LENGTH) return null;
  const info = line.slice(offset + length).trim();
  // A backtick fence cannot carry backticks in its info string: that is inline code.
  if (character === "`" && info.includes("`")) return null;
  return { character, length, indent: columns, language: languageOf(info) };
}

function languageOf(info: string): string | null {
  const word = FIRST_WORD.exec(info)?.[0] ?? "";
  return LANGUAGE_PATTERN.test(word) ? word : null;
}

export function isFenceClosing(line: string, fence: FenceOpening): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) return false;
  return runLength(trimmed, 0, trimmed.length, fence.character) === trimmed.length;
}

export interface Heading {
  readonly level: 3 | 4 | 5 | 6;
  readonly text: string;
}

// ATX levels 1..6 map to h3..h6, because the page itself owns h1 and h2.
const HEADING_LEVELS: readonly Heading["level"][] = [3, 4, 5, 6, 6, 6];

export function matchHeading(line: string): Heading | null {
  const { length: offset } = leadingIndent(line);
  const hashes = runLength(line, offset, line.length, "#");
  if (hashes === 0 || hashes > MAX_HEADING_HASHES) return null;
  const afterHashes = line.charAt(offset + hashes);
  if (afterHashes !== " " && afterHashes !== "\t") return null;
  const text = withoutClosingHashes(line.slice(offset + hashes).trim());
  if (text === "") return null;
  return { level: HEADING_LEVELS[hashes - 1] ?? 6, text };
}

/** "## Title ##" closes with hashes that are not part of the text. */
function withoutClosingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === "#") end--;
  if (end === text.length) return text;
  if (end === 0) return "";
  return text.charAt(end - 1) === " " ? text.slice(0, end).trimEnd() : text;
}

export function isThematicBreak(line: string): boolean {
  let marker = "";
  let count = 0;
  for (let index = 0; index < line.length; index++) {
    const character = line.charAt(index);
    if (character === " " || character === "\t") continue;
    if (marker === "") {
      if (!THEMATIC_BREAK_MARKERS.has(character)) return false;
      marker = character;
    } else if (character !== marker) {
      return false;
    }
    count++;
  }
  return count >= MIN_THEMATIC_BREAK_MARKERS;
}

/** Content of a blockquote line without its marker, or null when the line is not a quote. */
export function stripBlockquoteMarker(line: string): string | null {
  const { length: offset } = leadingIndent(line);
  if (line.charAt(offset) !== ">") return null;
  const contentStart = line.charAt(offset + 1) === " " ? offset + 2 : offset + 1;
  return line.slice(contentStart);
}

export interface ListMarker {
  readonly ordered: boolean;
  /** The written number of an ordered marker. 1 for an unordered one. */
  readonly number: number;
  readonly indent: number;
  /** Columns taken by the marker and the space after it. */
  readonly width: number;
  /** The text after the marker, on the same line. */
  readonly rest: string;
}

export function matchListMarker(line: string): ListMarker | null {
  const { columns, length: offset } = leadingIndent(line);
  const first = line.charAt(offset);
  if (UNORDERED_MARKERS.has(first)) {
    return isSpaceOrTab(line.charAt(offset + 1))
      ? {
          ordered: false,
          number: 1,
          indent: columns,
          width: 2,
          rest: line.slice(offset + 2).trim(),
        }
      : null;
  }
  return matchOrderedMarker(line, columns, offset);
}

function matchOrderedMarker(line: string, indent: number, offset: number): ListMarker | null {
  let end = offset;
  while (isDigit(line.charAt(end))) end++;
  const digits = end - offset;
  if (digits === 0 || digits > MAX_ORDERED_MARKER_DIGITS) return null;
  const delimiter = line.charAt(end);
  if (delimiter !== "." && delimiter !== ")") return null;
  if (!isSpaceOrTab(line.charAt(end + 1))) return null;
  return {
    ordered: true,
    number: Number(line.slice(offset, end)),
    indent,
    width: digits + 2,
    rest: line.slice(end + 2).trim(),
  };
}

function isDigit(character: string): boolean {
  return character >= "0" && character <= "9" && character !== "";
}

function isSpaceOrTab(character: string): boolean {
  return character === " " || character === "\t";
}
