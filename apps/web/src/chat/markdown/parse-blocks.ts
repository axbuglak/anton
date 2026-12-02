import { parseInline } from "./inline-parse.js";
import { MAX_BLOCKS, MAX_MARKDOWN_CHARS, MAX_NESTING } from "./limits.js";
import {
  type FenceOpening,
  type ListMarker,
  isBlank,
  isFenceClosing,
  isThematicBreak,
  leadingIndent,
  matchFenceOpening,
  matchHeading,
  matchListMarker,
  stripBlockquoteMarker,
  stripIndent,
} from "./line-patterns.js";
import type { Block } from "./types.js";

/**
 * Block parser. It works on lines, one pass per nesting level, and every construct consumes at
 * least one line, so the cost is linear in the input times MAX_NESTING. Anything it does not
 * recognise (tables, indented code, setext headings) stays paragraph text.
 */

const MAX_LIST_START = 999_999_999;
/** A list item's content is indented by at least this much more than its marker. */
const NESTED_INDENT_COLUMNS = 2;

interface ParseState {
  blocks: number;
}

interface Parsed {
  readonly block: Block;
  /** Index of the first line after the block. */
  readonly next: number;
}

/** Total: any string yields blocks, never an exception. Over a limit it falls back to `plain`. */
export function parseMarkdown(text: string): readonly Block[] {
  if (text.length > MAX_MARKDOWN_CHARS) return [{ type: "plain", text }];
  const lines = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  return parseLines(lines, 0, { blocks: 0 });
}

function parseLines(lines: readonly string[], depth: number, state: ParseState): Block[] {
  const blocks: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    if (isBlank(lines[index] ?? "")) {
      index++;
      continue;
    }
    if (state.blocks >= MAX_BLOCKS) {
      blocks.push({ type: "plain", text: lines.slice(index).join("\n") });
      break;
    }
    state.blocks++;
    const parsed = parseBlockAt(lines, index, depth, state);
    blocks.push(parsed.block);
    index = parsed.next;
  }
  return blocks;
}

function parseBlockAt(
  lines: readonly string[],
  index: number,
  depth: number,
  state: ParseState,
): Parsed {
  const line = lines[index] ?? "";
  const fence = matchFenceOpening(line);
  if (fence !== null) return parseFence(lines, index, fence);

  const heading = matchHeading(line);
  if (heading !== null) {
    const block: Block = {
      type: "heading",
      level: heading.level,
      children: parseInline(heading.text),
    };
    return { block, next: index + 1 };
  }
  if (isThematicBreak(line)) return { block: { type: "hr" }, next: index + 1 };

  if (depth < MAX_NESTING) {
    if (stripBlockquoteMarker(line) !== null) return parseBlockquote(lines, index, depth, state);
    const marker = matchListMarker(line);
    if (marker !== null) return parseList(lines, index, marker, depth, state);
  }
  return parseParagraph(lines, index, depth);
}

function parseFence(lines: readonly string[], index: number, fence: FenceOpening): Parsed {
  const content: string[] = [];
  let next = index + 1;
  // No closing fence is the streaming case: the code block stays open to the end of the input.
  while (next < lines.length && !isFenceClosing(lines[next] ?? "", fence)) {
    content.push(stripIndent(lines[next] ?? "", fence.indent));
    next++;
  }
  const block: Block = { type: "code", language: fence.language, text: content.join("\n") };
  return { block, next: Math.min(next + 1, lines.length) };
}

function parseBlockquote(
  lines: readonly string[],
  index: number,
  depth: number,
  state: ParseState,
): Parsed {
  const content: string[] = [];
  let next = index;
  while (next < lines.length) {
    const stripped = stripBlockquoteMarker(lines[next] ?? "");
    if (stripped !== null) {
      content.push(stripped);
    } else if (!isLazyContinuation(lines, next, content)) {
      break;
    } else {
      content.push((lines[next] ?? "").trim());
    }
    next++;
  }
  const block: Block = { type: "blockquote", children: parseLines(content, depth + 1, state) };
  return { block, next };
}

/** A non-quoted line that continues the quote's last paragraph (the model often omits the marker). */
function isLazyContinuation(
  lines: readonly string[],
  index: number,
  content: readonly string[],
): boolean {
  const previous = content[content.length - 1];
  if (previous === undefined || isBlank(previous)) return false;
  return !startsBlock(lines[index] ?? "");
}

function parseList(
  lines: readonly string[],
  index: number,
  first: ListMarker,
  depth: number,
  state: ParseState,
): Parsed {
  const items: Block[][] = [];
  let next = index;
  while (next < lines.length) {
    const marker = matchListMarker(lines[next] ?? "");
    if (marker === null || marker.ordered !== first.ordered) break;
    if (marker.indent >= first.indent + NESTED_INDENT_COLUMNS) break;
    const item = collectItem(lines, next, marker, first.indent);
    items.push(parseLines(item.lines, depth + 1, state));
    next = item.next;
  }
  const block: Block = {
    type: "list",
    ordered: first.ordered,
    start: Math.min(first.number, MAX_LIST_START),
    items,
  };
  return { block, next };
}

interface Item {
  readonly lines: string[];
  readonly next: number;
}

/** Gathers the lines of one item: its marker line, indented continuations and lazy lines. */
function collectItem(
  lines: readonly string[],
  index: number,
  marker: ListMarker,
  listIndent: number,
): Item {
  const contentIndent = listIndent + NESTED_INDENT_COLUMNS;
  const content = [marker.rest];
  let next = index + 1;
  while (next < lines.length) {
    const line = lines[next] ?? "";
    if (isBlank(line)) {
      const afterBlanks = skipBlankLines(lines, next);
      if (!continuesItem(lines[afterBlanks], contentIndent)) break;
      for (; next < afterBlanks; next++) content.push("");
      continue;
    }
    if (!isItemLine(line, content, contentIndent)) break;
    content.push(stripIndent(line, contentIndent));
    next++;
  }
  return { lines: content, next };
}

function skipBlankLines(lines: readonly string[], from: number): number {
  let index = from;
  while (index < lines.length && isBlank(lines[index] ?? "")) index++;
  return index;
}

/** After a blank line, only indented content stays in the item. A sibling marker starts the next. */
function continuesItem(line: string | undefined, contentIndent: number): boolean {
  return line !== undefined && leadingIndent(line).columns >= contentIndent;
}

function isItemLine(line: string, content: readonly string[], contentIndent: number): boolean {
  if (leadingIndent(line).columns >= contentIndent) return true;
  const previous = content[content.length - 1];
  const isParagraphText = previous !== undefined && !isBlank(previous);
  return isParagraphText && !startsBlock(line) && matchListMarker(line) === null;
}

/** Lines that interrupt a paragraph. An ordered marker only does so as "1.", so "2024. a" stays text. */
function startsBlock(line: string): boolean {
  if (matchFenceOpening(line) !== null || matchHeading(line) !== null) return true;
  if (isThematicBreak(line) || stripBlockquoteMarker(line) !== null) return true;
  const marker = matchListMarker(line);
  return marker !== null && (!marker.ordered || marker.number === 1);
}

function parseParagraph(lines: readonly string[], index: number, depth: number): Parsed {
  const content = [(lines[index] ?? "").trim()];
  let next = index + 1;
  while (next < lines.length) {
    const line = lines[next] ?? "";
    if (isBlank(line) || interruptsParagraph(line, depth)) break;
    content.push(line.trim());
    next++;
  }
  return { block: { type: "paragraph", children: parseInline(content.join("\n")) }, next };
}

/** Deeper than MAX_NESTING, quotes and lists are not recognised, so they stay paragraph text. */
function interruptsParagraph(line: string, depth: number): boolean {
  if (depth >= MAX_NESTING) {
    return matchFenceOpening(line) !== null || matchHeading(line) !== null || isThematicBreak(line);
  }
  return startsBlock(line);
}
