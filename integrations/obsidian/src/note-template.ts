import { toWellFormedText } from "./note-name.js";
import { VaultError } from "./vault-errors.js";

export const MAX_NOTE_TAGS = 10;
export const MAX_TAG_CHARS = 50;
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 50_000;

// Letters of any script, digits, `_`, `/` and `-`, with at least one letter (Obsidian's own rule).
const TAG_PATTERN = /^(?=[\p{L}\p{N}_/-]*\p{L})[\p{L}\p{N}_/-]+$/u;
const ID_PATTERN = /^[a-z]{2,12}_[0-9A-Za-z]{8,40}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// Every control character except tab and newline (CR is folded into LF first).
const BODY_CONTROL_CHARACTERS = /(?![\t\n])\p{Cc}|[\u2028\u2029]/gu;
const LINE_CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]+/gu;

// Obsidian plugins run code from note text: Templater on `<% %>`, Dataview on fenced blocks and
// inline `$=` queries. A plugin set to run on new files would execute model-authored text, so the
// trigger syntax is broken up (the text stays readable). A user-setting hazard, see ADR-0033.
export function neutralizePluginTriggers(text: string): string {
  return text
    .replace(/<%/g, "<\\%")
    .replace(/%>/g, "%\\>")
    .replace(
      /^([ \t]*(?:`{3,}|~{3,})[ \t]*)(dataviewjs|dataview|templater[\w-]*)/gim,
      "$1$2_disabled",
    )
    .replace(/`\$?=/g, "` =");
}

export interface NewNoteContent {
  readonly title: string;
  readonly body: string;
  readonly tags?: readonly string[];
  /** UTC ISO string with milliseconds. */
  readonly createdAt: string;
  /** Prefixed id of the conversation. Left out when it does not look like one. */
  readonly sourceConversation?: string | undefined;
}

export function isValidTag(tag: string): boolean {
  return tag.length <= MAX_TAG_CHARS && TAG_PATTERN.test(tag);
}

// Every frontmatter value is machine-checked above and double-quoted: nothing model-authored that
// is free text ever reaches the YAML block, so no value can add a key or end the block.
function quoted(value: string): string {
  return JSON.stringify(value);
}

/**
 * The text of a note Anton creates: a fixed frontmatter block (`created_by`, `created_at`,
 * optional `source_conversation` and `tags`), a heading with the title, then the body. The title
 * and body are untrusted: they can only appear AFTER the closing `---`, as plain Markdown. Throws
 * `invalid_path` for a bad tag or timestamp (a programming or validation error, not note content).
 */
export function buildNoteContent(note: NewNoteContent): string {
  if (!ISO_UTC_PATTERN.test(note.createdAt)) {
    throw new VaultError("invalid_content");
  }
  const tags = [...new Set(note.tags ?? [])];
  if (tags.length > MAX_NOTE_TAGS || !tags.every(isValidTag)) {
    throw new VaultError("invalid_content");
  }
  const lines = ["---", "created_by: anton", `created_at: ${quoted(note.createdAt)}`];
  if (note.sourceConversation !== undefined && ID_PATTERN.test(note.sourceConversation)) {
    lines.push(`source_conversation: ${quoted(note.sourceConversation)}`);
  }
  if (tags.length > 0) {
    lines.push(`tags: [${tags.map(quoted).join(", ")}]`);
  }
  lines.push("---", "");

  const cleanTitle = neutralizePluginTriggers(toWellFormedText(note.title))
    .replace(LINE_CONTROL_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .trim();
  // By code point, so a cut never splits a surrogate pair.
  const heading = Array.from(cleanTitle).slice(0, MAX_TITLE_CHARS).join("").trim();
  if (heading !== "") {
    lines.push(`# ${heading}`, "");
  }
  const body = neutralizePluginTriggers(toWellFormedText(note.body))
    .replace(/\r\n?/g, "\n")
    .replace(BODY_CONTROL_CHARACTERS, "")
    .trim();
  // `lines` ends with an empty entry, so the join already ends in one line break: add the blank line.
  return `${lines.join("\n")}\n${body}\n`;
}
