import { sha256Hex } from "./hash.js";
import type { NoteChunk, OffsetRange, ParseWarning, ParsedNote } from "./note-types.js";

export interface ChunkOptions {
  /** Target upper bound for a chunk in characters. A code block may push a chunk up to 2x. */
  maxChars: number;
  /** Characters repeated at the start of the next chunk of a long section. */
  overlapChars: number;
}

export const DEFAULT_CHUNK_OPTIONS: ChunkOptions = { maxChars: 1500, overlapChars: 150 };
const MIN_MAX_CHARS = 100;
const HEADING_SEPARATOR = " > ";

// Chunks tile the body (frontmatter excluded) from `bodyStart` to `analyzedEnd`. Pieces that are
// only whitespace are dropped, so the chunks cover every non-whitespace character.
export const MAX_CHUNKS = 5000;

export interface ChunkResult {
  chunks: NoteChunk[];
  warnings: ParseWarning[];
}

// Size rule: a chunk is at most `maxChars`, except that a fenced code block which does not fit is
// kept whole when the chunk can stay under 2 x `maxChars`, and a cut never separates a base
// character from the combining marks after it unless 32 marks in a row make that impossible.
export function chunkNote(
  parsed: ParsedNote,
  notePath: string,
  options: Partial<ChunkOptions> = {},
): ChunkResult {
  const maxChars = Math.max(
    MIN_MAX_CHARS,
    Math.floor(options.maxChars ?? DEFAULT_CHUNK_OPTIONS.maxChars),
  );
  const overlapChars = Math.min(
    Math.max(0, Math.floor(options.overlapChars ?? DEFAULT_CHUNK_OPTIONS.overlapChars)),
    Math.floor(maxChars / 4),
  );

  const chunks: NoteChunk[] = [];
  const warnings: ParseWarning[] = [];
  for (const section of buildSections(parsed)) {
    for (const piece of splitSection(
      parsed.text,
      section,
      parsed.codeBlocks,
      maxChars,
      overlapChars,
    )) {
      const text = parsed.text.slice(piece.start, piece.end);
      if (text.trim() === "") continue;
      if (chunks.length >= MAX_CHUNKS) {
        warnings.push({ code: "too_many_chunks" });
        return { chunks, warnings };
      }
      chunks.push({
        id: chunkId(notePath, piece.start, piece.end),
        notePath,
        headingPath: section.headingPath,
        headingPathText: section.headingPath.join(HEADING_SEPARATOR),
        start: piece.start,
        end: piece.end,
        text,
        contentHash: sha256Hex(text),
        overlap: piece.overlap,
      });
    }
  }
  return { chunks, warnings };
}

export function chunkId(notePath: string, start: number, end: number): string {
  return `chk_${sha256Hex(`${notePath}\0${String(start)}\0${String(end)}`).slice(0, 32)}`;
}

interface Section extends OffsetRange {
  headingPath: string[];
}

function buildSections(parsed: ParsedNote): Section[] {
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  let start = parsed.bodyStart;
  let path: string[] = [];

  for (const heading of parsed.headings) {
    if (heading.start > start) sections.push({ start, end: heading.start, headingPath: path });
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= heading.level) stack.pop();
    stack.push({ level: heading.level, text: heading.text });
    path = stack.map((h) => h.text).filter((t) => t !== "");
    start = heading.start;
  }
  if (parsed.analyzedEnd > start)
    sections.push({ start, end: parsed.analyzedEnd, headingPath: path });
  return sections;
}

interface Piece extends OffsetRange {
  overlap: number;
}

function splitSection(
  text: string,
  section: Section,
  codeBlocks: OffsetRange[],
  maxChars: number,
  overlapChars: number,
): Piece[] {
  const pieces: Piece[] = [];
  let start = section.start;
  let overlap = 0;
  let previousEnd = -1;
  for (;;) {
    const end = chooseEnd(text, start, section.end, codeBlocks, maxChars, previousEnd);
    pieces.push({ start, end, overlap });
    if (end >= section.end) return pieces;
    const wanted = Math.max(start + 1, end - overlapChars);
    const next = Math.min(forwardToBoundary(text, wanted), end);
    overlap = end - next;
    start = next;
    previousEnd = end;
  }
}

// Every piece must end strictly after the previous one, or it would add no new text.
function chooseEnd(
  text: string,
  start: number,
  sectionEnd: number,
  codeBlocks: OffsetRange[],
  maxChars: number,
  previousEnd: number,
): number {
  if (sectionEnd - start <= maxChars) return sectionEnd;
  const limit = start + maxChars;

  const block = blockAcross(codeBlocks, limit);
  if (block) {
    const blockEnd = Math.min(sectionEnd, lineEndAfter(text, block.end));
    if (block.start > previousEnd && block.start - start >= maxChars / 4) return block.start;
    if (blockEnd - start <= maxChars * 2) return blockEnd;
    // A block this large cannot be kept whole: cut it like any other text.
  }
  const end = naturalBreak(text, start, limit);
  if (end > previousEnd) return end;
  return Math.min(sectionEnd, backToBoundary(text, Math.max(limit, previousEnd + 1), previousEnd));
}

// Blocks are sorted and disjoint: binary search for the first one ending after `offset`.
function blockAcross(blocks: OffsetRange[], offset: number): OffsetRange | undefined {
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((blocks[mid]?.end ?? 0) > offset) high = mid;
    else low = mid + 1;
  }
  const block = blocks[low];
  return block && block.start < offset ? block : undefined;
}

function lineEndAfter(text: string, offset: number): number {
  if (text[offset] === "\r" && text[offset + 1] === "\n") return offset + 2;
  return text[offset] === "\n" ? offset + 1 : offset;
}

function naturalBreak(text: string, start: number, limit: number): number {
  const floor = start + Math.floor((limit - start) / 2);
  const lf = text.lastIndexOf("\n\n", limit - 2);
  const crlf = text.lastIndexOf("\r\n\r\n", limit - 4);
  const paragraph = Math.max(lf >= 0 ? lf + 2 : -1, crlf >= 0 ? crlf + 4 : -1);
  if (paragraph >= floor) return paragraph;
  const line = text.lastIndexOf("\n", limit - 1);
  if (line >= floor) return line + 1;
  return backToBoundary(text, limit, start);
}

const MAX_MARK_RUN = 32;
const COMBINING = /[\p{M}\u200d]/u;

// A cut at `pos` must not fall inside a surrogate pair or before a combining mark. Move back (not
// below `min`) to the base character; give up after MAX_MARK_RUN steps.
function backToBoundary(text: string, pos: number, min: number): number {
  let cut = pos;
  for (let step = 0; step < MAX_MARK_RUN && cut - 1 > min; step += 1) {
    if (!splitsCharacter(text, cut)) return cut;
    cut -= 1;
  }
  return splitsCharacter(text, cut) ? pos : cut;
}

// The overlap start moves forward to the next safe position instead.
function forwardToBoundary(text: string, pos: number): number {
  let cut = pos;
  for (let step = 0; step < MAX_MARK_RUN && splitsCharacter(text, cut); step += 1) cut += 1;
  return cut;
}

function splitsCharacter(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (Number.isNaN(code)) return false;
  if (code >= 0xdc00 && code <= 0xdfff) return true;
  return COMBINING.test(text[index] ?? "");
}
