export type ParseWarningCode =
  | "frontmatter_unclosed"
  | "frontmatter_too_large"
  | "frontmatter_invalid"
  | "frontmatter_unsupported"
  | "frontmatter_line_too_long"
  | "note_truncated"
  | "too_many_headings"
  | "too_many_links"
  | "too_many_tags"
  | "too_many_chunks";

// A warning carries a code and a 1-based line inside the frontmatter at most, never note content.
export interface ParseWarning {
  code: ParseWarningCode;
  line?: number;
}

export type FrontmatterScalar = string | number | boolean | null;
export type FrontmatterValue = FrontmatterScalar | FrontmatterScalar[];
// A Map, not an object: a key such as `__proto__` is then plain data.
export type Frontmatter = Map<string, FrontmatterValue>;

export interface NoteHeading {
  level: number;
  text: string;
  /** Offset of the `#` line start in the original text. */
  start: number;
  /** Offset just after the heading text (before the line break). */
  end: number;
}

export interface NoteLink {
  target: string;
  heading: string | null;
  alias: string | null;
  start: number;
  end: number;
}

export interface OffsetRange {
  start: number;
  end: number;
}

export interface ParsedNote {
  /** The original text, untouched. Every offset refers to it. */
  text: string;
  /** sha256 of the original text, for change detection. */
  contentHash: string;
  frontmatter: Frontmatter;
  title: string | null;
  tags: string[];
  links: NoteLink[];
  headings: NoteHeading[];
  /** Fenced code blocks in the body, from the opening to the closing fence line. */
  codeBlocks: OffsetRange[];
  /** Offset where the Markdown body starts (after BOM and frontmatter). */
  bodyStart: number;
  /** Offset where analysis stopped: text.length unless the note was over the size cap. */
  analyzedEnd: number;
  warnings: ParseWarning[];
}

export interface NoteChunk {
  /** `chk_` plus a hash of path and offsets: identical input gives identical ids. */
  id: string;
  notePath: string;
  /** Headings from the outermost to the nearest, for example ["Project", "Plan", "Risks"]. */
  headingPath: string[];
  headingPathText: string;
  /** Offsets into the original text: text.slice(start, end) === the chunk text. */
  start: number;
  end: number;
  text: string;
  contentHash: string;
  /** How many leading characters repeat the end of the previous chunk of the same section. */
  overlap: number;
}
