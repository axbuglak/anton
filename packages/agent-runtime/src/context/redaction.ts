import type {
  AssistantMessage,
  ContentPart,
  JsonObject,
  JsonValue,
  Message,
  ToolCall,
} from "@anton/domain";
import { escapeForFrame } from "../framing/escape-for-frame.js";
import {
  MAX_REDACTION_DEPTH,
  MAX_REDACTION_TEXT_CHARS,
  REDACTION_MARKER,
  TOO_LARGE_MARKER,
  type Redactor,
} from "./types.js";

export interface RedactorOptions {
  /** Exact secret values (the gateway key, later the Brave key) that must never leave the process. */
  readonly literals: readonly string[];
}

// Word boundary in front of a key. The plain lookbehind keeps ordinary words that end in "sk"
// ("task-", "risk-") and "my_sk-" out. But inside a JSON string or a frame a line break or a
// control is written as an escape, so the character in front of a key is the last character of
// the escape: the letter of `\n`, `\t`, `\r`, `\b`, `\f`, a hex digit of `\u001b`, or the `m` that
// ends a colour sequence (raw or escaped). Those count as a boundary too. Every lookbehind is
// bounded and tests a few characters, so the scan stays linear.
const HEX_ESCAPE_BOUNDARY = "(?<=\\\\u[0-9a-fA-F]{4})";
const ESCAPE_BOUNDARY = [
  "(?<=\\\\[nrtbf])",
  HEX_ESCAPE_BOUNDARY,
  "(?<=(?:\\x1b|\\\\u001[bB])\\[[0-9;]{0,20}m)",
].join("|");

// Built-in secret shapes. Every pattern is linear: no nested quantifiers, no alternation that
// can overlap, and every `{n,}` run is over one character class that the next token cannot match.
// Deliberately absent: generic long hex or base64, which would mask git SHAs and ordinary data.
const SECRET_PATTERNS: readonly RegExp[] = [
  // Header plus body. A body line break is a real whitespace character, or in a JSON or frame
  // payload the two characters `\n`, `\r`, `\t` or the escape `\u000a` / `\u000d` (what
  // `escapeForFrame` writes). Every alternative starts with a different character, so the loop is
  // linear. The body excludes `<`, `>`, `"` and any other backslash sequence, so a match never
  // swallows a frame tag, a closing quote or another JSON escape (the payload stays valid JSON).
  /-----BEGIN [A-Z ]{0,20}PRIVATE KEY-----(?:[A-Za-z0-9+/=\s]|\\[nrt]|\\u000[aAdD])*/g,
  // Case-insensitive for the scheme word (RFC 9110); the token class already holds both cases.
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
  new RegExp(`(?:(?<![A-Za-z0-9_])|${ESCAPE_BOUNDARY})sk-[A-Za-z0-9_-]{20,}`, "g"),
  new RegExp(`(?:(?<![A-Z0-9])|${HEX_ESCAPE_BOUNDARY})(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])`, "g"),
  /gh[pousr]_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{22,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
];

function maskPatterns(text: string): string {
  return SECRET_PATTERNS.reduce(
    (current, pattern) => current.replace(pattern, REDACTION_MARKER),
    text,
  );
}

// Masking one secret can expose the boundary of the next: a lookbehind that saw a letter now sees
// `]`. Each such exposure costs one more pass, and an adversarial chain of adjacent keys could cost
// a pass per key (quadratic on a 2 MB result). So the passes are capped, and text that is still
// changing after the cap is masked whole. That is fail closed, and the marker is a fixpoint, so
// redaction stays idempotent.
export const MAX_CHANGING_MASK_PASSES = 4;

/**
 * Repeats `maskOnce` until it changes nothing. Exported only so the cap can be tested: the built-in
 * shapes settle in two passes at most (a key's body swallows the next key's first character), so no
 * real input reaches the cap and the test drives it with a synthetic step.
 */
export function maskToFixpoint(text: string, maskOnce: (current: string) => string): string {
  let current = text;
  for (let pass = 0; pass <= MAX_CHANGING_MASK_PASSES; pass += 1) {
    const next = maskOnce(current);
    if (next === current) return current;
    current = next;
  }
  return REDACTION_MARKER;
}

const MARKERS: readonly string[] = [REDACTION_MARKER, TOO_LARGE_MARKER];

/**
 * A literal inside a marker (such as `[REDACTED:`) would match the mask it leaves behind, so a
 * second pass would mask the mask and redaction would not be idempotent.
 */
function occursInAMarker(text: string): boolean {
  return MARKERS.some((marker) => marker.includes(text));
}

/**
 * The spellings a literal can have in text that is not raw: JSON string content (`"` as `\"`,
 * `\` as `\\`, controls as `\n` or `\u0007`), and the frame escape on top of that or on the raw
 * text (`<`, `>`, `&`, controls, U+2028 as `\uXXXX`). They are derived, so they are not subject
 * to the minimum length the composition root enforces on the configured literal.
 */
function spellingsOf(literal: string): string[] {
  const jsonContent = JSON.stringify(literal).slice(1, -1);
  return [literal, jsonContent, escapeForFrame(jsonContent), escapeForFrame(literal)];
}

/** Longest first: a literal that contains another one is masked whole, not around its middle. */
function normalizeLiterals(literals: readonly string[]): string[] {
  const configured = literals.filter((literal) => literal !== "" && !occursInAMarker(literal));
  const spellings = new Set(configured.flatMap(spellingsOf));
  return [...spellings]
    .filter((spelling) => !occursInAMarker(spelling))
    .sort((first, second) => second.length - first.length);
}

/**
 * Built-in secret shapes plus the exact literals. Linear patterns only, fail closed: text over
 * `MAX_REDACTION_TEXT_CHARS` becomes `TOO_LARGE_MARKER`, and a throwing pattern propagates (the
 * caller fails the run, it never sends raw text). Never logs a match.
 *
 * Literals are matched as plain text, in their raw, JSON-escaped and frame-escaped spellings.
 * A literal that is a substring of a marker is ignored (it would break idempotence), and the
 * composition root refuses such an entry at load.
 */
export function createRedactor(options: RedactorOptions): Redactor {
  const literals = normalizeLiterals(options.literals);
  return (text) => {
    if (text.length > MAX_REDACTION_TEXT_CHARS) return TOO_LARGE_MARKER;
    const withoutLiterals = literals.reduce(
      (current, literal) => current.split(literal).join(REDACTION_MARKER),
      text,
    );
    return maskToFixpoint(withoutLiterals, maskPatterns);
  };
}

function redactJsonValue(value: JsonValue, redactor: Redactor, depth: number): JsonValue {
  if (typeof value === "string") {
    return depth > MAX_REDACTION_DEPTH ? REDACTION_MARKER : redactor(value);
  }
  if (typeof value !== "object" || value === null) return value;
  // Fail closed: a subtree below the limit is replaced, never sent unscanned.
  if (depth > MAX_REDACTION_DEPTH) return REDACTION_MARKER;
  return Array.isArray(value)
    ? redactJsonArray(value, redactor, depth)
    : redactJsonObject(value as JsonObject, redactor, depth);
}

function redactJsonArray(
  items: readonly JsonValue[],
  redactor: Redactor,
  depth: number,
): readonly JsonValue[] {
  const redacted = items.map((item) => redactJsonValue(item, redactor, depth + 1));
  return redacted.some((item, index) => item !== items[index]) ? redacted : items;
}

function redactJsonObject(value: JsonObject, redactor: Redactor, depth: number): JsonObject {
  const entries = Object.entries(value);
  const redacted = entries.map(
    ([key, member]) => [key, redactJsonValue(member, redactor, depth + 1)] as const,
  );
  const changed = redacted.some(([, member], index) => member !== entries[index]?.[1]);
  // fromEntries defines own properties, so a JSON key named `__proto__` stays plain data.
  return changed ? Object.fromEntries(redacted) : value;
}

function redactPart(part: ContentPart, redactor: Redactor): ContentPart {
  if (part.type !== "text") return part;
  const text = redactor(part.text);
  return text === part.text ? part : { ...part, text };
}

function redactParts<Part extends ContentPart>(
  parts: readonly Part[],
  redactor: Redactor,
): readonly Part[] {
  const redacted = parts.map((part) => redactPart(part, redactor) as Part);
  return redacted.some((part, index) => part !== parts[index]) ? redacted : parts;
}

function redactToolCalls(calls: readonly ToolCall[], redactor: Redactor): readonly ToolCall[] {
  const redacted = calls.map((call): ToolCall => {
    const argumentsObject = redactJsonObject(call.arguments, redactor, 0);
    return argumentsObject === call.arguments ? call : { ...call, arguments: argumentsObject };
  });
  return redacted.some((call, index) => call !== calls[index]) ? redacted : calls;
}

function redactAssistant(message: AssistantMessage, redactor: Redactor): AssistantMessage {
  const content = redactParts(message.content, redactor);
  const toolCalls = redactToolCalls(message.toolCalls, redactor);
  return content === message.content && toolCalls === message.toolCalls
    ? message
    : { ...message, content, toolCalls };
}

function redactMessage(message: Message, redactor: Redactor): Message {
  switch (message.role) {
    case "system":
    case "tool": {
      const content = redactor(message.content);
      return content === message.content ? message : { ...message, content };
    }
    case "user": {
      const content = redactParts(message.content, redactor);
      return content === message.content ? message : { ...message, content };
    }
    case "assistant":
      return redactAssistant(message, redactor);
    default:
      return assertNever(message);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled message variant: ${JSON.stringify(value)}`);
}

/**
 * Applies `redactor` to every text of every message, including string leaves of tool-call
 * arguments (keys are not redacted, depth capped at `MAX_REDACTION_DEPTH`). Never mutates: it
 * returns new objects only where a text changed and the original object otherwise.
 */
export function redactMessages(messages: readonly Message[], redactor: Redactor): Message[] {
  return messages.map((message) => redactMessage(message, redactor));
}
