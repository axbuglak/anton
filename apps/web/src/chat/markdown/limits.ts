import { MAX_ASSISTANT_TEXT_LENGTH } from "@anton/shared";

/** Longer text is shown as plain text, unparsed. */
export const MAX_MARKDOWN_CHARS = MAX_ASSISTANT_TEXT_LENGTH;
export const MAX_BLOCKS = 2000;
/** Nested blockquotes and lists deeper than this are flattened into plain text. */
export const MAX_NESTING = 3;
/** Work budget for inline parsing, per input character. */
export const MAX_INLINE_STEPS_PER_CHAR = 40;
export const MAX_URL_LENGTH = 2048;
/** Emphasis, strong and link text nested deeper than this stay literal. Bounds recursion. */
export const MAX_INLINE_DEPTH = 6;
