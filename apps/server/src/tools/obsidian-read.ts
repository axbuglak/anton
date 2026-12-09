import { escapeForFrame } from "@anton/agent-runtime";
import { VaultError, parseNote } from "@anton/integration-obsidian";
import type { NoteContent, NoteHeading, VaultErrorCode } from "@anton/integration-obsidian";
import type { JsonValue } from "@anton/domain";
import { defineTool } from "@anton/tool-registry";
import type { DefinedTool } from "@anton/tool-registry";
import { z } from "zod";
import { NOTE_TRUST_LABEL } from "./obsidian-search.js";

export const OBSIDIAN_READ_TOOL_ID = "obsidian.read";
/**
 * Budget of the note text in one result, measured as it reaches the model: JSON-encoded and then
 * escaped for the data frame (`<`, `>` and `&` cost 6, a quote or a control character 2 to 6).
 * Plain text counts one per character. With the frontmatter (2000), the title, the path and the
 * notice the whole result stays near 15000 in the worst case, below the default per-result cap
 * of 20000 (`ANTON_TOOL_MAX_RESULT_CHARS`), so the pipeline never cuts the continuation notice.
 */
export const OBSIDIAN_READ_MAX_TEXT_CHARS = 8_000;
export const OBSIDIAN_READ_MAX_START_CHAR = 1_048_576;
const MAX_TITLE_CHARS = 200;
export const OBSIDIAN_READ_MAX_PATH_LENGTH = 512;
export const OBSIDIAN_READ_MAX_HEADING_LENGTH = 200;
export const OBSIDIAN_READ_MAX_LINE_NUMBER = 1_000_000;
const MAX_FRONTMATTER_OUTPUT_CHARS = 2_000;
const MAX_HEADINGS_OUTPUT_CHARS = 2_000;
const MAX_LISTED_HEADINGS = 20;
const READ_TIMEOUT_MS = 10_000;
const READ_KEYWORDS = [
  "notes",
  "note",
  "read",
  "open",
  "obsidian",
  "notiz",
  "lesen",
  "прочитай",
  "заметка",
  "заметки",
  "нотатка",
  "нотатки",
  "прочитати",
  "відкрий",
] as const;

/** The part of the memory service this tool needs. Every path decision stays behind it. */
export interface NoteReader {
  readNote(path: string): Promise<NoteContent>;
}

// What the model reads about a refused read: fixed text, never the path it sent or an OS message.
type ReadErrorCode =
  | "invalid_path"
  | "not_a_note"
  | "not_found"
  | "too_large"
  | "unavailable"
  | "heading_not_found"
  | "range_out_of_bounds";

const READ_ERROR_MESSAGES: Record<ReadErrorCode, string> = {
  invalid_path: "The path is not a valid vault-relative note path such as Folder/Note.md.",
  not_a_note: "The path is not a Markdown note.",
  // One answer for a missing note, an excluded folder and a path outside the vault: the model (and
  // a note that hijacks it) must not be able to probe which private folders exist.
  not_found: "No readable note at this path. Use obsidian.search to find the right path.",
  too_large: "The note is larger than the allowed size and cannot be read.",
  unavailable: "The vault could not be read right now.",
  heading_not_found:
    "The note has no heading with this text. Pick one of availableHeadings, or read without a heading.",
  range_out_of_bounds: "The start line or start character is past the end of the note.",
};

const VAULT_TO_READ_ERROR: Record<VaultErrorCode, ReadErrorCode> = {
  invalid_path: "invalid_path",
  path_escapes_vault: "not_found",
  not_readable: "not_found",
  not_writable: "not_found",
  not_a_note: "not_a_note",
  not_found: "not_found",
  too_large: "too_large",
  too_many_notes: "unavailable",
  too_deep: "unavailable",
  name_unavailable: "unavailable",
  invalid_content: "invalid_path",
  vault_unavailable: "unavailable",
  io_error: "unavailable",
};

function errorResult(code: ReadErrorCode, extra: Record<string, JsonValue> = {}): JsonValue {
  return { status: "error", code, message: READ_ERROR_MESSAGES[code], ...extra };
}

interface Selection {
  /** 1-based, inclusive, counted in lines of the note body (after the frontmatter). */
  readonly fromLine: number;
  readonly toLine: number;
}

/** Start offset of every line of `body`. */
function lineStartsOf(body: string): number[] {
  const starts = [0];
  for (let index = body.indexOf("\n"); index !== -1; index = body.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return starts;
}

/** 1-based line that holds `offset`. */
function lineOfOffset(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

/** The section of a heading runs to the next heading of the same or a higher level. */
function sectionOf(
  headings: readonly NoteHeading[],
  index: number,
  bodyStart: number,
  starts: readonly number[],
  totalLines: number,
): Selection {
  const heading = headings[index] as NoteHeading;
  const next = headings.slice(index + 1).find((candidate) => candidate.level <= heading.level);
  const fromLine = lineOfOffset(starts, heading.start - bodyStart);
  const toLine = next === undefined ? totalLines : lineOfOffset(starts, next.start - bodyStart) - 1;
  return { fromLine, toLine: Math.max(fromLine, toLine) };
}

/** What `text` costs in the model's context: JSON-encoded, then escaped for the frame, no quotes. */
function costOf(text: string): number {
  return escapeForFrame(JSON.stringify(text)).length - 2;
}

const NEWLINE_COST = 2; // "\n" inside a JSON string

function frontmatterOf(frontmatter: ReadonlyMap<string, JsonValue>): {
  entries: JsonValue[];
  omitted: number;
} {
  const entries: JsonValue[] = [];
  let used = 0;
  for (const [key, value] of frontmatter) {
    const entry = { key, value };
    used += escapeForFrame(JSON.stringify(entry)).length;
    if (used > MAX_FRONTMATTER_OUTPUT_CHARS) break;
    entries.push(entry);
  }
  return { entries, omitted: frontmatter.size - entries.length };
}

function headingsWithinBudget(headings: readonly NoteHeading[]): string[] {
  const listed: string[] = [];
  let used = 0;
  for (const heading of headings.slice(0, MAX_LISTED_HEADINGS)) {
    used += costOf(heading.text) + 3;
    if (used > MAX_HEADINGS_OUTPUT_CHARS) break;
    listed.push(heading.text);
  }
  return listed;
}

interface Piece {
  readonly text: string;
  readonly lastLine: number;
  /** Where to continue, absent when everything selected was returned. */
  readonly next?: { readonly startLine: number; readonly startChar: number };
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Whole lines while they fit the budget. When the first line alone does not fit, as much of it as
 * fits (whole code points). `next` names the exact line and character offset that continues with
 * no gap and no overlap.
 */
function takeLines(lines: readonly string[], selection: Selection, startChar: number): Piece {
  const taken: string[] = [];
  let used = 0;
  for (let line = selection.fromLine; line <= selection.toLine; line += 1) {
    const offset = line === selection.fromLine ? startChar : 0;
    const text = (lines[line - 1] ?? "").slice(offset);
    // Every character costs at least one, so a longer line cannot fit and is not measured.
    const cost = text.length > OBSIDIAN_READ_MAX_TEXT_CHARS ? Infinity : costOf(text);
    const joinCost = taken.length > 0 ? NEWLINE_COST : 0;
    if (used + joinCost + cost <= OBSIDIAN_READ_MAX_TEXT_CHARS) {
      taken.push(text);
      used += joinCost + cost;
      continue;
    }
    if (taken.length > 0) {
      return {
        text: taken.join("\n"),
        lastLine: line - 1,
        next: { startLine: line, startChar: 0 },
      };
    }
    let consumed = 0;
    let spent = 0;
    for (const character of text) {
      spent += costOf(character);
      if (spent > OBSIDIAN_READ_MAX_TEXT_CHARS) break;
      consumed += character.length;
    }
    return {
      text: text.slice(0, consumed),
      lastLine: line,
      next: { startLine: line, startChar: offset + consumed },
    };
  }
  return { text: taken.join("\n"), lastLine: selection.toLine };
}

function noticeFor(next: NonNullable<Piece["next"]>, endLine: number, totalLines: number): string {
  const startChar = next.startChar > 0 ? `, "startChar": ${String(next.startChar)}` : "";
  return `Truncated at the cap of ${String(OBSIDIAN_READ_MAX_TEXT_CHARS)} characters (counted after JSON and frame escaping, so text full of quotes or angle brackets shows less). The note has ${String(totalLines)} lines. Continue with range {"startLine": ${String(next.startLine)}, "endLine": ${String(endLine)}${startChar}}.`;
}

function toReadResult(
  note: NoteContent,
  request: {
    heading?: string | undefined;
    range?:
      | { startLine: number; endLine?: number | undefined; startChar?: number | undefined }
      | undefined;
  },
): JsonValue {
  const parsed = parseNote(note.content);
  const body = note.content.slice(parsed.bodyStart);
  const lines = body.split(/\r?\n/);
  // A final line break does not start a new line.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;
  const starts = lineStartsOf(body);

  let selection: Selection = { fromLine: 1, toLine: totalLines };
  let selectionInfo: { [key: string]: JsonValue } = { kind: "note" };
  let startChar = 0;
  if (request.heading !== undefined) {
    const wanted = request.heading.normalize("NFC").trim();
    const matches = parsed.headings
      .map((heading, index) => ({ heading, index }))
      .filter((entry) => entry.heading.text.normalize("NFC").trim() === wanted);
    const first = matches[0];
    if (first === undefined) {
      return errorResult("heading_not_found", {
        // Heading texts are note content: same label as every other note-derived field.
        trust: NOTE_TRUST_LABEL,
        availableHeadings: headingsWithinBudget(parsed.headings),
      });
    }
    selection = sectionOf(parsed.headings, first.index, parsed.bodyStart, starts, totalLines);
    // Several equal headings: the first is returned, a line range reads the others.
    selectionInfo = {
      kind: "heading",
      heading: first.heading.text.slice(0, MAX_TITLE_CHARS),
      headingMatches: matches.length,
    };
  } else if (request.range !== undefined) {
    startChar = request.range.startChar ?? 0;
    const firstLine = lines[request.range.startLine - 1];
    if (firstLine === undefined || startChar > firstLine.length) {
      return errorResult("range_out_of_bounds", { totalLines });
    }
    // A start inside a surrogate pair moves to the next code point. Advertised offsets never do.
    if (startChar > 0 && isLowSurrogate(firstLine.charCodeAt(startChar))) startChar += 1;
    selection = {
      fromLine: request.range.startLine,
      toLine: Math.min(request.range.endLine ?? totalLines, totalLines),
    };
    selectionInfo = { kind: "range", startChar };
  }

  const piece = takeLines(lines, selection, startChar);
  const frontmatter = frontmatterOf(parsed.frontmatter);
  return {
    status: "ok",
    trust: NOTE_TRUST_LABEL,
    path: note.path,
    title: parsed.title === null ? null : parsed.title.slice(0, MAX_TITLE_CHARS),
    frontmatter: frontmatter.entries,
    frontmatterTruncated: frontmatter.omitted > 0,
    ...(frontmatter.omitted > 0 ? { frontmatterOmittedEntries: frontmatter.omitted } : {}),
    selection: selectionInfo,
    lines: { from: selection.fromLine, to: piece.lastLine, total: totalLines },
    truncated: piece.next !== undefined,
    ...(piece.next === undefined
      ? {}
      : {
          notice: noticeFor(piece.next, selection.toLine, totalLines),
          next: {
            startLine: piece.next.startLine,
            endLine: selection.toLine,
            ...(piece.next.startChar > 0 ? { startChar: piece.next.startChar } : {}),
          },
        }),
    text: piece.text,
  };
}

/**
 * Reads one note, or one section or line range of it. A thin wrapper: the path goes to the vault
 * unchanged and the vault decides what is readable, so the tool has no path rules of its own. A
 * refused read is a normal result with a fixed code (the pipeline would reduce a thrown error to
 * "the tool failed", which the model cannot act on). The note text is untrusted data.
 */
export function createObsidianReadTool(vault: NoteReader): DefinedTool {
  return defineTool({
    id: OBSIDIAN_READ_TOOL_ID,
    description:
      "Read one Obsidian note by its vault-relative path (for example Projects/Plan.md), as returned by obsidian.search. Optionally pass a heading (ATX '#' headings only, not underlined ones) to read only that section, or a line range to read a long note in pieces. Output is capped: when it is cut, follow the 'next' arguments. Frontmatter is returned separately. Cite the path in your answer.",
    input: z
      .strictObject({
        path: z
          .string()
          .min(1)
          .max(OBSIDIAN_READ_MAX_PATH_LENGTH)
          .describe("Vault-relative note path, such as Folder/Note.md."),
        heading: z
          .string()
          .min(1)
          .max(OBSIDIAN_READ_MAX_HEADING_LENGTH)
          .optional()
          .describe("Heading text of the section to read."),
        range: z
          .strictObject({
            startLine: z.number().int().min(1).max(OBSIDIAN_READ_MAX_LINE_NUMBER),
            endLine: z.number().int().min(1).max(OBSIDIAN_READ_MAX_LINE_NUMBER).optional(),
            startChar: z.number().int().min(0).max(OBSIDIAN_READ_MAX_START_CHAR).optional(),
          })
          .refine((range) => range.endLine === undefined || range.endLine >= range.startLine)
          .optional()
          .describe(
            "Lines of the note body (after the frontmatter), counted from 1. startChar is a character offset inside the first line, to read a very long line in slices.",
          ),
      })
      .refine((input) => input.heading === undefined || input.range === undefined),
    risk: "low",
    permissions: ["memory.read"],
    timeoutMs: READ_TIMEOUT_MS,
    category: "obsidian",
    keywords: READ_KEYWORDS,
    execute: async (input, context) => {
      context.signal.throwIfAborted();
      let note: NoteContent;
      try {
        note = await vault.readNote(input.path);
      } catch (error) {
        if (error instanceof VaultError) return errorResult(VAULT_TO_READ_ERROR[error.code]);
        throw error;
      }
      return toReadResult(note, { heading: input.heading, range: input.range });
    },
  });
}
