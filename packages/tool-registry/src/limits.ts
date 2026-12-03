/**
 * Wire length of an ID: the length plus one extra character per dot, because the provider
 * adapter encodes `.` as `__` (ADR-0010) and the wire name may be at most 64 characters.
 */
export const MAX_TOOL_ID_WIRE_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;
export const MAX_INPUT_SCHEMA_BYTES = 8192;
export const MAX_SCHEMA_DEPTH = 16;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_TOOLS = 256;
export const MAX_KEYWORDS = 16;
export const MAX_KEYWORD_LENGTH = 32;
/** Every string value inside an input schema (description, title, enum member, ...). */
export const MAX_SCHEMA_STRING_LENGTH = 1024;
/** Every object key inside an input schema (property names, `$comment`-style keywords, ...). */
export const MAX_SCHEMA_KEY_LENGTH = 128;
/**
 * Serialized size of one tool result. P3-03 may apply a lower per-run cap on top of this: this
 * is the hard ceiling no tool may exceed, whatever the run budget says.
 */
export const MAX_TOOL_RESULT_CHARS = 1_000_000;
