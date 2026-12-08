import { MAX_FRONTMATTER_CHARS, parseYamlSubset } from "./frontmatter-yaml.js";
import { sha256Hex } from "./hash.js";
import type {
  Frontmatter,
  NoteHeading,
  NoteLink,
  OffsetRange,
  ParseWarning,
  ParsedNote,
} from "./note-types.js";

// Hard cap on how much of a note is analyzed and chunked. Beyond it the rest is ignored with a
// warning, so one pathological file cannot stall the indexer. Matches the 1 MiB read cap in bytes.
export const MAX_ANALYZED_CHARS = 1024 * 1024;

const BOM = "﻿";
const WIKI_LINK = /\[\[([^[\]\n|]+?)(?:\|([^[\]\n]*))?\]\]/g;
// A tag needs a non-digit; letters of any script are fine. The lookbehind keeps `[[Note#Head]]`,
// URLs with fragments and `a#b` out.
const INLINE_TAG = /(?<![\p{L}\p{N}_/&#(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu;

export function parseNote(text: string): ParsedNote {
  const warnings: ParseWarning[] = [];
  const contentHash = sha256Hex(text);
  const analyzedEnd = computeAnalyzedEnd(text);
  if (analyzedEnd < text.length) warnings.push({ code: "note_truncated" });

  const front = readFrontmatter(text, analyzedEnd, warnings);
  const body = scanBody(text, front.bodyStart, analyzedEnd);

  const tags = unique([...frontmatterTags(front.data), ...body.tags]).slice(0, MAX_TAGS);
  for (const code of body.capped) warnings.push({ code });
  return {
    text,
    contentHash,
    frontmatter: front.data,
    title: frontmatterTitle(front.data) ?? body.headings.find((h) => h.level === 1)?.text ?? null,
    tags,
    links: body.links,
    headings: body.headings,
    codeBlocks: body.codeBlocks,
    bodyStart: front.bodyStart,
    analyzedEnd,
    warnings,
  };
}

function computeAnalyzedEnd(text: string): number {
  if (text.length <= MAX_ANALYZED_CHARS) return text.length;
  const code = text.charCodeAt(MAX_ANALYZED_CHARS - 1);
  // Do not cut a surrogate pair in half.
  return code >= 0xd800 && code <= 0xdbff ? MAX_ANALYZED_CHARS - 1 : MAX_ANALYZED_CHARS;
}

function readFrontmatter(
  text: string,
  limit: number,
  warnings: ParseWarning[],
): { data: Frontmatter; bodyStart: number } {
  const start = text.startsWith(BOM) ? 1 : 0;
  const empty: Frontmatter = new Map();
  const open = lineAt(text, start, limit);
  if (open.content !== "---") return { data: empty, bodyStart: start };

  let cursor = open.next;
  while (cursor < limit) {
    const line = lineAt(text, cursor, limit);
    if (line.content === "---" || line.content === "...") {
      const source = text.slice(open.next, cursor);
      if (source.length > MAX_FRONTMATTER_CHARS) {
        warnings.push({ code: "frontmatter_too_large" });
        return { data: empty, bodyStart: line.next };
      }
      const parsed = parseYamlSubset(source);
      warnings.push(...parsed.warnings);
      return { data: parsed.data, bodyStart: line.next };
    }
    cursor = line.next;
  }
  // No closing fence: treat the whole text as body so no content is hidden.
  warnings.push({ code: "frontmatter_unclosed" });
  return { data: empty, bodyStart: start };
}

interface Line {
  content: string;
  /** Offset of the next line start (after the line break), or `limit`. */
  next: number;
  end: number;
}

function lineAt(text: string, start: number, limit: number): Line {
  const newline = text.indexOf("\n", start);
  const lineEnd = newline === -1 || newline >= limit ? limit : newline;
  const end = lineEnd > start && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
  return {
    content: text.slice(start, end).trimEnd(),
    next: lineEnd < limit ? lineEnd + 1 : limit,
    end,
  };
}

interface BodyScan {
  headings: NoteHeading[];
  links: NoteLink[];
  tags: string[];
  codeBlocks: OffsetRange[];
  capped: Set<ParseWarning["code"]>;
}

// Limits keep one hostile note from using unbounded memory or time. A line longer than
// MAX_BODY_LINE_CHARS is plain text: no heading, tag or link work, but it still counts for offsets
// and is chunked like any other text.
export const MAX_BODY_LINE_CHARS = 4096;
export const MAX_HEADING_TEXT_CHARS = 200;
export const MAX_HEADINGS = 5000;
export const MAX_LINKS = 5000;
export const MAX_TAGS = 500;

const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

function scanBody(text: string, from: number, limit: number): BodyScan {
  const out: BodyScan = { headings: [], links: [], tags: [], codeBlocks: [], capped: new Set() };
  let fence: { marker: string; length: number; start: number } | null = null;
  let cursor = from;
  let inList = false;
  let prevBlank = true;
  let prevIndentedCode: boolean = false;

  while (cursor < limit) {
    const raw = lineAt(text, cursor, limit);
    const lineStart = cursor;
    const lineEnd = raw.end;
    cursor = raw.next;
    const length = lineEnd - lineStart;

    if (length > MAX_BODY_LINE_CHARS) {
      prevBlank = false;
      prevIndentedCode = false;
      continue;
    }
    const line = text.slice(lineStart, lineEnd);
    const blank = line.trim() === "";

    if (fence) {
      if (isFenceClose(line, fence.marker, fence.length)) {
        out.codeBlocks.push({ start: fence.start, end: lineEnd });
        fence = null;
      }
      continue;
    }
    const open = fenceOpen(line);
    if (open) {
      fence = { marker: open.marker, length: open.length, start: lineStart };
      prevBlank = false;
      prevIndentedCode = false;
      continue;
    }

    const indented = line.startsWith("    ") || line.startsWith("\t");
    const trimmed = line.trimStart();
    if (!indented && !blank) inList = LIST_MARKER.test(trimmed);
    // Indented code needs a blank line (or more indented code) before it, and is not a list body.
    const indentedCode: boolean = indented && !blank && !inList && (prevBlank || prevIndentedCode);
    prevBlank = blank;
    prevIndentedCode = indentedCode || (blank && prevIndentedCode);
    if (indentedCode) continue;

    const heading = parseAtxHeading(line);
    if (heading) {
      if (out.headings.length < MAX_HEADINGS) {
        out.headings.push({ ...heading, start: lineStart, end: lineEnd });
      } else out.capped.add("too_many_headings");
    }
    collectInline(line, lineStart, heading !== null, out);
  }
  if (fence) out.codeBlocks.push({ start: fence.start, end: limit });
  return out;
}

// Offset after blockquote markers and one list marker, so a fence in `> ` or `- ` is found.
function containerPrefixEnd(line: string): number {
  let i = 0;
  while (line[i] === " " || line[i] === "\t") i += 1;
  while (line[i] === ">") {
    i += 1;
    if (line[i] === " ") i += 1;
    while (line[i] === " ") i += 1;
  }
  const marker = LIST_MARKER.exec(line.slice(i, i + 12));
  if (marker) {
    i += marker[0].length;
    while (line[i] === " ") i += 1;
  }
  return i;
}

function fenceOpen(line: string): { marker: string; length: number } | null {
  const rest = line.slice(containerPrefixEnd(line));
  const marker = rest[0];
  if (marker !== "`" && marker !== "~") return null;
  let n = 0;
  while (rest[n] === marker) n += 1;
  if (n < 3) return null;
  // A backtick fence cannot have a backtick in its info string (then it is inline code).
  if (marker === "`" && rest.indexOf("`", n) !== -1) return null;
  return { marker, length: n };
}

function isFenceClose(line: string, marker: string, length: number): boolean {
  const rest = line.slice(containerPrefixEnd(line));
  let n = 0;
  while (rest[n] === marker) n += 1;
  return n >= length && rest.slice(n).trim() === "";
}

// Linear ATX heading parse (no regex backtracking). Text is capped, offsets stay exact.
function parseAtxHeading(line: string): { level: number; text: string } | null {
  let i = 0;
  while (i < 3 && line[i] === " ") i += 1;
  let level = 0;
  while (line[i] === "#") {
    level += 1;
    i += 1;
  }
  if (level < 1 || level > 6) return null;
  const next = line[i];
  if (next !== undefined && next !== " " && next !== "\t") return null;
  let body = line.slice(i).trim();
  // Optional closing sequence: trailing #s preceded by whitespace (or the whole body).
  let end = body.length;
  while (end > 0 && body[end - 1] === "#") end -= 1;
  if (end === 0) body = "";
  else if (end < body.length && (body[end - 1] === " " || body[end - 1] === "\t")) {
    body = body.slice(0, end).trimEnd();
  }
  return { level, text: capHeadingText(body) };
}

function capHeadingText(text: string): string {
  if (text.length <= MAX_HEADING_TEXT_CHARS) return text;
  const code = text.charCodeAt(MAX_HEADING_TEXT_CHARS - 1);
  const cut =
    code >= 0xd800 && code <= 0xdbff ? MAX_HEADING_TEXT_CHARS - 1 : MAX_HEADING_TEXT_CHARS;
  return text.slice(0, cut);
}

function collectInline(line: string, lineStart: number, isHeading: boolean, out: BodyScan): void {
  const masked = maskInlineCode(line);
  for (const m of masked.matchAll(WIKI_LINK)) {
    const inner = m[1] ?? "";
    const hash = inner.indexOf("#");
    // In a table cell the pipe is written `\|`, which leaves a trailing backslash on the target.
    const target = (hash === -1 ? inner : inner.slice(0, hash)).replace(/\\$/, "").trim();
    const heading =
      hash === -1
        ? null
        : inner
            .slice(hash + 1)
            .replace(/\\$/, "")
            .trim() || null;
    if (target === "" && heading === null) continue;
    if (out.links.length >= MAX_LINKS) {
      out.capped.add("too_many_links");
      break;
    }
    out.links.push({
      target,
      heading,
      alias: m[2] === undefined ? null : m[2].trim() || null,
      start: lineStart + m.index,
      end: lineStart + m.index + m[0].length,
    });
  }
  if (out.tags.length >= MAX_TAGS) {
    if (line.includes("#")) out.capped.add("too_many_tags");
    return;
  }
  // Hide link bodies from the tag scan, then scan.
  const noLinks = masked.replace(WIKI_LINK, (s) => " ".repeat(s.length));
  const scanned = isHeading
    ? noLinks.replace(/^ {0,3}#{1,6}(?=\s|$)/, (s) => " ".repeat(s.length))
    : noLinks;
  for (const m of scanned.matchAll(INLINE_TAG)) {
    const tag = (m[1] ?? "").replace(/[-/]+$/, "");
    if (tag === "" || !/\p{L}/u.test(tag)) continue;
    if (out.tags.length >= MAX_TAGS) {
      out.capped.add("too_many_tags");
      break;
    }
    out.tags.push(tag);
  }
}

// Replace `inline code` with spaces of the same length so offsets stay valid. Linear: a run of k
// backticks opens a span that ends at the next run of exactly k backticks. No closing run means
// the backticks are literal.
function maskInlineCode(line: string): string {
  if (!line.includes("`")) return line;
  const chars = line.split("");
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let runEnd = i;
    while (line[runEnd] === "`") runEnd += 1;
    const k = runEnd - i;
    let search = runEnd;
    let close = -1;
    while (search < line.length) {
      const at = line.indexOf("`", search);
      if (at === -1) break;
      let e = at;
      while (line[e] === "`") e += 1;
      if (e - at === k) {
        close = e;
        break;
      }
      search = e;
    }
    if (close === -1) {
      i = runEnd;
      continue;
    }
    for (let m = i; m < close; m += 1) chars[m] = " ";
    i = close;
  }
  return chars.join("");
}

function frontmatterTitle(data: Frontmatter): string | null {
  const title = data.get("title");
  return typeof title === "string" && title.trim() !== "" ? title.trim() : null;
}

function frontmatterTags(data: Frontmatter): string[] {
  const out: string[] = [];
  for (const key of ["tags", "tag"]) {
    const value = data.get(key);
    const parts = Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value.split(/[\s,]+/)
        : [];
    for (const part of parts) {
      if (typeof part !== "string") continue;
      const tag = part.trim().replace(/^#/, "");
      if (tag !== "") out.push(tag);
    }
  }
  return out;
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}
