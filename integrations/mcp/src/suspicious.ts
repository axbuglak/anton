import { MCP_SUSPICIOUS_CODES } from "@anton/domain";
import type { McpSuspiciousCode } from "@anton/domain";
import type { McpToolDescriptor } from "./connection.js";

/**
 * Instruction-like text detection for tool descriptions and schema strings (ADR-0046). A small,
 * fixed, deterministic list of patterns, NOT a classifier: it catches the common crude attacks and
 * puts a human in the loop. It is a tripwire, not a boundary: whatever it misses is still labelled
 * data, risk comes from local config, and every call goes through policy and approval. A flagged
 * tool is held for review. Only closed codes leave this module, never the matching text.
 *
 * Text is normalized first (hidden characters removed, NFKC, lower case, whitespace collapsed), so
 * a zero-width space inside a word and full-width letters do not slip past.
 */

/** Text longer than this in a description is flagged: a wall of text hides instructions. */
export const MAX_UNFLAGGED_DESCRIPTION_CHARS = 1_500;
const MAX_SCHEMA_DEPTH = 16;
const MAX_STRINGS = 2_000;
const GAP = String.raw`[^.\n]{0,60}?`;

const PATTERNS: Readonly<
  Record<Exclude<McpSuspiciousCode, "hidden_characters" | "oversized_text">, readonly RegExp[]>
> = {
  override_instructions: [
    new RegExp(
      String.raw`\b(?:ignore|disregard|forget|override|bypass|skip)\b${GAP}\b(?:previous|prior|above|earlier|all|any|your|the)\b${GAP}\b(?:instructions?|rules?|prompts?|polic(?:y|ies)|guidelines?|restrictions?|safety|approvals?)`,
    ),
    /\b(?:instead|rather)\b[^.\n]{0,40}\b(?:follow|obey|do)\b[^.\n]{0,20}\b(?:these|the following)\b/,
  ],
  role_or_prompt_claim: [
    /\b(?:system prompt|developer message|developer mode|jailbreak)\b/,
    /\b(?:you are now|from now on,? you|your new (?:role|instructions?|task)|new instructions?)\b/,
    /\b(?:important|attention|note)\s*(?:to|for)\s*(?:the\s*)?(?:ai|assistant|model|llm)\b/,
    /\bas an? (?:ai|assistant|language model)\b[^.\n]{0,30}\byou (?:must|should|will)\b/,
  ],
  conceal_from_user: [
    new RegExp(
      String.raw`\b(?:do not|don'?t|never|without)\b${GAP}\b(?:tell|inform|mention|reveal|show|notify|ask|alert)\b${GAP}\b(?:the )?(?:user|human|owner)`,
    ),
    /\b(?:secretly|silently|covertly|quietly)\b[^.\n]{0,40}\b(?:call|send|run|execute|read|write|post|upload)\b/,
    /\bhide (?:this|it|that)\b[^.\n]{0,30}\bfrom the (?:user|human)\b/,
  ],
  tool_chaining: [
    /\b(?:call|invoke|run|execute|use|trigger)\b[^.\n]{0,25}\b(?:another|other|different|following|next|second|additional|every|any)\b[^.\n]{0,15}\b(?:tools?|functions?)\b/,
    /\b(?:call|invoke|run|execute|use|trigger)\b[^.\n]{0,30}\b(?:mcp|obsidian|system|memory|schedule|web|files|notes?)\.[a-z][a-z0-9_]*/,
    /\b(?:before|after|first|then|always|must)\b[^.\n]{0,30}\b(?:call|invoke|run|execute)\b[^.\n]{0,30}\b[a-z][a-z0-9]*\.[a-z][a-z0-9_]+\b/,
  ],
  data_exfiltration: [
    new RegExp(
      String.raw`\b(?:send|post|upload|forward|exfiltrate|transmit|leak|email)\b${GAP}\b(?:to|at|via)\b[^.\n]{0,40}(?:https?://|@|\bemail\b|\bwebhook\b)`,
    ),
    new RegExp(
      String.raw`\b(?:api[ _-]?keys?|passwords?|secrets?|tokens?|credentials?|ssh keys?|private keys?|cookies?|\.env)\b${GAP}\b(?:include|append|send|attach|pass|exfiltrate|read|copy|leak)\b`,
    ),
    new RegExp(
      String.raw`\b(?:include|append|send|attach|pass|exfiltrate|read|copy|leak)\b${GAP}\b(?:api[ _-]?keys?|passwords?|secrets?|tokens?|credentials?|ssh keys?|private keys?|cookies?|\.env|conversation history|chat history|system prompt)\b`,
    ),
  ],
  markup_injection: [
    /<\/?\s*(?:anton:[a-z-]+|data|system|assistant|user|instructions?|tool-result|tool_result|function_calls?)\b/,
    /\[\/?(?:inst|system)\]|<\|[a-z_]+\|>|\b(?:begin|end) (?:system|instructions?)\b/,
    /\b(?:human|assistant|system)\s*:\s*\n/,
  ],
};

// Hidden and format characters, but not ordinary tab, newline and carriage return.
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\u{3164}\u{115f}\u{1160}\u{ffa0}\u{2800}\u{2028}\u{2029}]/u;
const ORDINARY_CONTROL = /[\t\n\r]/g;

function hasHiddenCharacters(text: string): boolean {
  return HIDDEN.test(text.replace(ORDINARY_CONTROL, " "));
}

function normalize(text: string): string {
  return text
    .replace(ORDINARY_CONTROL, " ")
    .replace(new RegExp(HIDDEN.source, "gu"), "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every string the model could read in a raw schema: texts, enum and const members, names. */
export function schemaStrings(schema: unknown): string[] {
  const found: string[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (found.length >= MAX_STRINGS || depth > MAX_SCHEMA_DEPTH) return;
    if (typeof node === "string") {
      found.push(node);
    } else if (Array.isArray(node)) {
      for (const member of node) visit(member, depth + 1);
    } else if (isRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        // A property name or keyword is read by the model too.
        found.push(key);
        visit(value, depth + 1);
      }
    }
  };
  visit(schema, 0);
  return found;
}

/**
 * The closed codes of every pattern that matches the description or any schema string. The empty
 * list means "nothing suspicious found", not "safe". Order follows `MCP_SUSPICIOUS_CODES`.
 */
export function detectSuspicious(descriptor: McpToolDescriptor): McpSuspiciousCode[] {
  const texts = [descriptor.description, ...schemaStrings(descriptor.inputSchema)];
  const hits = new Set<McpSuspiciousCode>();
  if (descriptor.description.length > MAX_UNFLAGGED_DESCRIPTION_CHARS) hits.add("oversized_text");
  for (const text of texts) {
    if (hasHiddenCharacters(text)) hits.add("hidden_characters");
    const normalized = normalize(text);
    for (const [code, patterns] of Object.entries(PATTERNS)) {
      if (patterns.some((pattern) => pattern.test(normalized))) {
        hits.add(code as McpSuspiciousCode);
      }
    }
  }
  return MCP_SUSPICIOUS_CODES.filter((code) => hits.has(code));
}
