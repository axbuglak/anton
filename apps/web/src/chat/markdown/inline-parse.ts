import { MAX_INLINE_DEPTH, MAX_INLINE_STEPS_PER_CHAR } from "./limits.js";
import { isAlphanumeric, isAsciiPunctuation, isWhitespace, runLength } from "./scan.js";
import { toSafeHref } from "./safe-url.js";
import type { Inline } from "./types.js";

/**
 * Inline parser: one left-to-right scanner with bounded lookahead.
 *
 * Every character a lookahead scans is charged to a per-paragraph budget. When the budget is
 * spent, or nesting is too deep, the rest is emitted as literal text. That keeps hostile input
 * (`*a *a *a ...`, `[[[[`, unmatched backtick runs) linear instead of quadratic.
 */

const MAX_DELIMITER_LENGTH = 3;
const EMPHASIS_MARKERS: ReadonlySet<string> = new Set(["*", "_"]);
const RUN_MARKERS: ReadonlySet<string> = new Set(["*", "_", "`"]);
const SPECIAL_CHARACTERS: ReadonlySet<string> = new Set(["\\", "\n", "`", "*", "_", "[", "!"]);
const TITLE_QUOTES: ReadonlySet<string> = new Set(['"', "'"]);
const DESTINATION_ESCAPE = /\\([!-/:-@[-`{-~])/gu;
const FALLBACK_IMAGE_LABEL = "image";

interface Context {
  readonly text: string;
  stepsLeft: number;
}

interface Scope {
  readonly depth: number;
  readonly allowLinks: boolean;
}

interface Output {
  readonly nodes: Inline[];
  pending: string;
}

export function parseInline(text: string): readonly Inline[] {
  const context: Context = { text, stepsLeft: MAX_INLINE_STEPS_PER_CHAR * text.length };
  return parseRange(context, 0, text.length, { depth: 0, allowLinks: true });
}

function parseRange(context: Context, start: number, end: number, scope: Scope): Inline[] {
  const output: Output = { nodes: [], pending: "" };
  let index = start;
  while (index < end) {
    index = parseAt(context, output, index, end, scope);
  }
  flush(output);
  return output.nodes;
}

/** Consumes at least one character at `index` and returns the index after what it consumed. */
function parseAt(
  context: Context,
  output: Output,
  index: number,
  end: number,
  scope: Scope,
): number {
  const character = context.text.charAt(index);
  if (character === "\n") {
    pushNode(output, { type: "br" });
    return index + 1;
  }
  if (character === "\\") return parseEscape(context, output, index, end);
  const literalOnly = scope.depth > MAX_INLINE_DEPTH || context.stepsLeft <= 0;
  if (!literalOnly) {
    const next = tryConstruct(context, output, index, end, scope);
    if (next !== null) return next;
  }
  return appendLiteral(context, output, index, end);
}

function tryConstruct(
  context: Context,
  output: Output,
  index: number,
  end: number,
  scope: Scope,
): number | null {
  const character = context.text.charAt(index);
  if (character === "`") return tryCodeSpan(context, output, index, end);
  if (EMPHASIS_MARKERS.has(character)) return tryEmphasis(context, output, index, end, scope);
  if (!scope.allowLinks) return null;
  if (character === "[" || character === "!") return tryLink(context, output, index, end, scope);
  return null;
}

function parseEscape(context: Context, output: Output, index: number, end: number): number {
  const escaped = index + 1 < end ? context.text.charAt(index + 1) : "";
  if (!isAsciiPunctuation(escaped)) {
    output.pending += "\\";
    return index + 1;
  }
  output.pending += escaped;
  return index + 2;
}

/** A delimiter run is consumed whole, so a failed run is never rescanned character by character. */
function appendLiteral(context: Context, output: Output, index: number, end: number): number {
  const character = context.text.charAt(index);
  let next = index + 1;
  if (RUN_MARKERS.has(character)) {
    next = index + runLength(context.text, index, end, character);
  } else if (!SPECIAL_CHARACTERS.has(character)) {
    while (next < end && !SPECIAL_CHARACTERS.has(context.text.charAt(next))) next++;
  }
  output.pending += context.text.slice(index, next);
  return next;
}

function flush(output: Output): void {
  if (output.pending === "") return;
  output.nodes.push({ type: "text", text: output.pending });
  output.pending = "";
}

function pushNode(output: Output, node: Inline): void {
  flush(output);
  output.nodes.push(node);
}

/** Spends `amount` steps. False when the budget is gone, so the caller abandons its lookahead. */
function charge(context: Context, amount: number): boolean {
  context.stepsLeft -= amount;
  return context.stepsLeft >= 0;
}

// Code spans

function tryCodeSpan(context: Context, output: Output, index: number, end: number): number | null {
  const openLength = runLength(context.text, index, end, "`");
  const contentStart = index + openLength;
  const closeAt = findCodeSpanClose(context, contentStart, end, openLength);
  if (closeAt === null) return null;
  pushNode(output, { type: "code", text: codeSpanText(context.text.slice(contentStart, closeAt)) });
  return closeAt + openLength;
}

/** A run of n backticks closes only at a run of exactly n. */
function findCodeSpanClose(
  context: Context,
  from: number,
  end: number,
  length: number,
): number | null {
  let index = from;
  while (index < end) {
    if (context.text.charAt(index) !== "`") {
      if (!charge(context, 1)) return null;
      index++;
      continue;
    }
    const run = runLength(context.text, index, end, "`");
    if (!charge(context, run)) return null;
    if (run === length) return index;
    index += run;
  }
  return null;
}

function codeSpanText(raw: string): string {
  const text = raw.replaceAll("\n", " ");
  const padded = text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "";
  return padded ? text.slice(1, -1) : text;
}

// Emphasis and strong

function tryEmphasis(
  context: Context,
  output: Output,
  index: number,
  end: number,
  scope: Scope,
): number | null {
  const marker = context.text.charAt(index);
  const run = runLength(context.text, index, end, marker);
  const delimiter = Math.min(run, MAX_DELIMITER_LENGTH);
  const contentStart = index + delimiter;
  if (!canOpen(context.text, marker, index, contentStart, end)) return null;
  const closeAt = findEmphasisClose(context, marker, delimiter, contentStart, end);
  if (closeAt === null) return null;
  const inner = parseRange(context, contentStart, closeAt, deeper(scope));
  pushNode(output, wrapEmphasis(delimiter, inner));
  return closeAt + delimiter;
}

function deeper(scope: Scope, allowLinks: boolean = scope.allowLinks): Scope {
  return { depth: scope.depth + 1, allowLinks };
}

function wrapEmphasis(delimiter: number, children: readonly Inline[]): Inline {
  if (delimiter === 1) return { type: "em", children };
  if (delimiter === 2) return { type: "strong", children };
  return { type: "strong", children: [{ type: "em", children }] };
}

/** The opener must be followed by non-space, and an underscore must not sit inside a word. */
function canOpen(
  text: string,
  marker: string,
  index: number,
  contentStart: number,
  end: number,
): boolean {
  if (contentStart >= end || isWhitespace(text.charAt(contentStart))) return false;
  return marker !== "_" || !isAlphanumeric(text.charAt(index - 1));
}

/**
 * A closing run follows non-space, and an underscore closer is not followed by a word character.
 * It matches the opener's length exactly, or is a run of three ending an emphasis or strong span
 * (`**bold *em***`), whose leftover delimiters then parse as the nested span.
 */
function closeOffset(
  text: string,
  marker: string,
  runStart: number,
  run: number,
  delimiter: number,
): number | null {
  if (run !== delimiter && !(run === MAX_DELIMITER_LENGTH && delimiter < run)) return null;
  if (isWhitespace(text.charAt(runStart - 1))) return null;
  const closeAt = runStart + run - delimiter;
  if (marker === "_" && isAlphanumeric(text.charAt(runStart + run))) return null;
  return closeAt;
}

/** Returns the start of the closing delimiter. */
function findEmphasisClose(
  context: Context,
  marker: string,
  delimiter: number,
  from: number,
  end: number,
): number | null {
  let index = from;
  while (index < end) {
    if (!charge(context, 1)) return null;
    const character = context.text.charAt(index);
    if (character === "\\") {
      index += 2;
    } else if (character === "`") {
      index = skipCodeSpan(context, index, end);
    } else if (character === marker) {
      const run = runLength(context.text, index, end, marker);
      if (!charge(context, run)) return null;
      const closeAt =
        index > from ? closeOffset(context.text, marker, index, run, delimiter) : null;
      if (closeAt !== null) return closeAt;
      index += run;
    } else {
      index++;
    }
  }
  return null;
}

/** A marker inside a code span does not close emphasis, so the whole span is stepped over. */
function skipCodeSpan(context: Context, index: number, end: number): number {
  const openLength = runLength(context.text, index, end, "`");
  const closeAt = findCodeSpanClose(context, index + openLength, end, openLength);
  return closeAt === null ? index + openLength : closeAt + openLength;
}

// Links and images

interface Destination {
  readonly raw: string;
  /** Index after the closing parenthesis. */
  readonly next: number;
}

function tryLink(
  context: Context,
  output: Output,
  index: number,
  end: number,
  scope: Scope,
): number | null {
  const isImage = context.text.charAt(index) === "!";
  const labelStart = (isImage ? index + 1 : index) + 1;
  if (context.text.charAt(labelStart - 1) !== "[") return null;
  const labelEnd = findLabelEnd(context, labelStart, end);
  if (labelEnd === null || labelEnd + 1 >= end || context.text.charAt(labelEnd + 1) !== "(") {
    return null;
  }
  const destination = parseDestination(context, labelEnd + 2, end);
  if (destination === null) return null;

  const href = toSafeHref(unescapePunctuation(destination.raw));
  if (isImage) {
    pushImageAsLink(output, context.text.slice(labelStart, labelEnd), href);
  } else {
    pushLink(output, parseRange(context, labelStart, labelEnd, deeper(scope, false)), href);
  }
  return destination.next;
}

/** An unsafe URL leaves the label as plain text. */
function pushLink(output: Output, label: readonly Inline[], href: string | null): void {
  if (href === null) {
    flush(output);
    output.nodes.push(...label);
    return;
  }
  const children = label.length > 0 ? label : [{ type: "text", text: href } as const];
  pushNode(output, { type: "link", href, children });
}

/** An image never becomes an element: loading it would send a request the user did not make. */
function pushImageAsLink(output: Output, rawAlt: string, href: string | null): void {
  const label = rawAlt.replaceAll("\n", " ").trim() || FALLBACK_IMAGE_LABEL;
  const text: Inline = { type: "text", text: label };
  if (href === null) {
    pushNode(output, text);
    return;
  }
  pushNode(output, { type: "link", href, children: [text] });
}

/** Index of the `]` that balances the `[` before `from`. */
function findLabelEnd(context: Context, from: number, end: number): number | null {
  let depth = 1;
  let index = from;
  while (index < end) {
    if (!charge(context, 1)) return null;
    const character = context.text.charAt(index);
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "[") depth++;
    if (character === "]") depth--;
    if (depth === 0) return index;
    index++;
  }
  return null;
}

/** Parses `url`, `url "title"` or `url 'title'` up to the closing parenthesis. The title is dropped. */
function parseDestination(context: Context, from: number, end: number): Destination | null {
  const start = skipWhitespace(context.text, from, end);
  const urlEnd = findDestinationEnd(context, start, end);
  if (urlEnd === null || urlEnd === start) return null;

  let index = skipWhitespace(context.text, urlEnd, end);
  if (index > urlEnd && TITLE_QUOTES.has(context.text.charAt(index))) {
    const afterTitle = skipTitle(context, index, end);
    if (afterTitle === null) return null;
    index = skipWhitespace(context.text, afterTitle, end);
  }
  if (index >= end || context.text.charAt(index) !== ")") return null;
  return { raw: context.text.slice(start, urlEnd), next: index + 1 };
}

/** The destination ends at whitespace or at the first unbalanced `)`. */
function findDestinationEnd(context: Context, from: number, end: number): number | null {
  let depth = 0;
  let index = from;
  while (index < end) {
    if (!charge(context, 1)) return null;
    const character = context.text.charAt(index);
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (isWhitespace(character)) break;
    if (character === "(") depth++;
    if (character === ")") {
      if (depth === 0) break;
      depth--;
    }
    index++;
  }
  return Math.min(index, end);
}

/** Returns the index after the closing quote of a title that starts at `from`. */
function skipTitle(context: Context, from: number, end: number): number | null {
  const quote = context.text.charAt(from);
  let index = from + 1;
  while (index < end) {
    if (!charge(context, 1)) return null;
    const character = context.text.charAt(index);
    if (character === "\\") index += 2;
    else if (character === quote) return index + 1;
    else index++;
  }
  return null;
}

function skipWhitespace(text: string, from: number, end: number): number {
  let index = from;
  while (index < end && isWhitespace(text.charAt(index))) index++;
  return index;
}

function unescapePunctuation(text: string): string {
  return text.replace(DESTINATION_ESCAPE, "$1");
}
