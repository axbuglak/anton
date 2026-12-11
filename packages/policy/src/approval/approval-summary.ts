import { MAX_APPROVAL_SUMMARY_CHARS, isSafeApprovalText, type JsonValue } from "@anton/domain";

/**
 * The summary on an approval record is built by the server from tool metadata and from
 * arguments the SERVER declared for that tool. It is never model prose and never the full
 * arguments (ADR-0038). Three kinds of declared field exist, and free text is not one of them
 * by default:
 *
 * - `enum`: the value must be one of the listed strings, otherwise it is shown as `?`.
 * - `length`: only the size is shown (characters of a string, items of an array).
 * - `short_text`: a short identifier such as a folder. Cleaned, redacted, capped at
 *   `MAX_SHORT_TEXT_CHARS`. Never declare a note body or a memory text this way.
 *
 * What the user needs in order to decide on a body or a memory text is the exact argument,
 * which P5-04 shows from the paused call itself, not from this stored record.
 */
export type SummaryField =
  | {
      readonly kind: "enum";
      readonly argument: string;
      readonly label: string;
      readonly values: readonly string[];
    }
  | { readonly kind: "length"; readonly argument: string; readonly label: string }
  /** The names of the keys of an object argument, never their values. */
  | { readonly kind: "keys"; readonly argument: string; readonly label: string }
  /** The risk a prefix of an id argument gives it (`light` of `light.kitchen`), from a closed table. */
  | {
      readonly kind: "risk_by_prefix";
      readonly argument: string;
      readonly label: string;
      readonly risks: Readonly<Record<string, string>>;
      readonly fallback: string;
    }
  | {
      readonly kind: "short_text";
      readonly argument: string;
      readonly label: string;
      readonly maxChars?: number;
    };

export interface SummaryDeclaration {
  readonly toolId: string;
  readonly fields: readonly SummaryField[];
  /**
   * True only when EVERY argument value that matters is displayed (a closed value or a short
   * text shown in full), so deciding on the summary alone is an informed decision. Absent means
   * false. A client that cannot show the exact arguments (Telegram, ADR-0057) offers Approve only
   * for such a tool; a size, a key list or a cut text does not qualify.
   */
  readonly fullyShown?: true;
}

export interface SummaryToolFacts {
  readonly id: string;
  /** Display label from tool metadata. Cleaned and capped here. */
  readonly name: string;
  readonly risk: string;
}

export const MAX_SHORT_TEXT_CHARS = 80;
const DEFAULT_SHORT_TEXT_CHARS = 60;
const MAX_NAME_CHARS = 60;
const MAX_FIELDS_PER_TOOL = 8;
const MAX_ENUM_VALUES = 32;
const UNKNOWN_VALUE = "?";
const ELLIPSIS = "…";
const MASK_PATTERN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/gu;
// Combining marks (Zalgo stacks) and Unicode tag characters (U+E0000 block, invisible text).
const STRIP_PATTERN = /[\p{M}\u{E0000}-\u{E007F}]/gu;
const ARGUMENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ENUM_VALUE_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;
const KEY_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const MAX_LISTED_KEYS = 8;
const LABEL_PATTERN = /^[A-Za-z][A-Za-z0-9 ]{0,29}$/;

export class SummaryDeclarationError extends Error {
  constructor() {
    super("The approval summary declaration is not valid.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
  }
}

/** Checks a declaration once, at startup. A bad one stops the wiring instead of leaking later. */
export function assertValidSummaryDeclaration(declaration: SummaryDeclaration): void {
  const { fields } = declaration;
  if (fields.length > MAX_FIELDS_PER_TOOL) throw new SummaryDeclarationError();
  const seen = new Set<string>();
  for (const field of fields) {
    if (
      !ARGUMENT_NAME_PATTERN.test(field.argument) ||
      !LABEL_PATTERN.test(field.label) ||
      // A derived field (`risk_by_prefix`) reads an argument another field may show as well.
      (field.kind !== "risk_by_prefix" && seen.has(field.argument))
    ) {
      throw new SummaryDeclarationError();
    }
    if (field.kind !== "risk_by_prefix") seen.add(field.argument);
    if (field.kind === "enum") {
      if (
        field.values.length === 0 ||
        field.values.length > MAX_ENUM_VALUES ||
        !field.values.every((value) => ENUM_VALUE_PATTERN.test(value))
      ) {
        throw new SummaryDeclarationError();
      }
    }
    if (field.kind === "risk_by_prefix") {
      const levels = new Set(["low", "medium", "high"]);
      if (
        !levels.has(field.fallback) ||
        Object.values(field.risks).some((risk) => !levels.has(risk)) ||
        Object.keys(field.risks).length > MAX_ENUM_VALUES * 2
      ) {
        throw new SummaryDeclarationError();
      }
    }
    if (
      field.kind === "short_text" &&
      field.maxChars !== undefined &&
      !(
        Number.isInteger(field.maxChars) &&
        field.maxChars >= 1 &&
        field.maxChars <= MAX_SHORT_TEXT_CHARS
      )
    ) {
      throw new SummaryDeclarationError();
    }
  }
}

function clean(text: string): string {
  return text.replace(STRIP_PATTERN, "").replace(MASK_PATTERN, " ").replace(/\s+/gu, " ").trim();
}

function cap(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // Cut by code point so a surrogate pair is never split.
  let kept = "";
  for (const point of text) {
    if (kept.length + point.length > maxChars - ELLIPSIS.length) break;
    kept += point;
  }
  return `${kept}${ELLIPSIS}`;
}

function readArgument(input: JsonValue, argument: string): JsonValue | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  // Own data property only: an inherited or accessor member is not an argument.
  const descriptor = Object.getOwnPropertyDescriptor(input, argument);
  return descriptor !== undefined && "value" in descriptor
    ? (descriptor.value as JsonValue)
    : undefined;
}

function renderField(
  field: SummaryField,
  value: JsonValue | undefined,
  redact: (text: string) => string,
): string {
  switch (field.kind) {
    case "enum":
      return typeof value === "string" && field.values.includes(value) ? value : UNKNOWN_VALUE;
    case "length":
      if (typeof value === "string") return `${String(value.length)} characters`;
      if (Array.isArray(value)) return `${String(value.length)} items`;
      return UNKNOWN_VALUE;
    case "keys": {
      if (value === undefined) return "none";
      if (typeof value !== "object" || value === null || Array.isArray(value)) return UNKNOWN_VALUE;
      const names = Object.keys(value)
        .filter((key) => KEY_NAME_PATTERN.test(key))
        .sort()
        .slice(0, MAX_LISTED_KEYS);
      return names.length === 0 ? "none" : names.join(",");
    }
    case "risk_by_prefix": {
      if (typeof value !== "string") return field.fallback;
      const prefix = value.slice(0, Math.max(value.indexOf("."), 0));
      return Object.hasOwn(field.risks, prefix)
        ? (field.risks[prefix] ?? field.fallback)
        : field.fallback;
    }
    case "short_text": {
      if (typeof value !== "string") return UNKNOWN_VALUE;
      const shown = cap(clean(redact(value)), field.maxChars ?? DEFAULT_SHORT_TEXT_CHARS);
      // Quoted, so a value such as `Inbox; Body: 0 characters` stays inside one quoted field and
      // cannot pass for a second one. JSON.stringify escapes the quote and the backslash.
      return shown === "" ? UNKNOWN_VALUE : JSON.stringify(shown);
    }
  }
}

/**
 * Builds the stored summary. Always safe text of at most `MAX_APPROVAL_SUMMARY_CHARS`: the
 * result is checked with the same rule the repository applies, and a result that fails it is
 * replaced by the fixed form without any argument value.
 */
export function buildApprovalSummary(
  tool: SummaryToolFacts,
  declaration: SummaryDeclaration | undefined,
  input: JsonValue,
  redact: (text: string) => string,
): string {
  const name = cap(clean(tool.name), MAX_NAME_CHARS) || tool.id;
  const head = `${name} (${tool.id}, ${tool.risk} risk)`;
  const parts = (declaration?.fields ?? []).map(
    (field) => `${field.label}: ${renderField(field, readArgument(input, field.argument), redact)}`,
  );
  const summary = cap([head, ...parts].join("; "), MAX_APPROVAL_SUMMARY_CHARS);
  return isSafeApprovalText(summary, MAX_APPROVAL_SUMMARY_CHARS)
    ? summary
    : `${tool.id} needs approval`;
}
