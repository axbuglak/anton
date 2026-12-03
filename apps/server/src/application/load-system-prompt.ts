import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SystemPrompt } from "./chat-service.js";

/**
 * Where the assistant behavior lives. The file sits OUTSIDE `src/` (like the database migrations),
 * so the same relative path resolves from `src/application` (dev, tests) and from the compiled
 * `dist/application`: both are two levels below `apps/server`. The deploy image must ship the
 * `prompts/` directory next to `dist/`, or start-up fails fast with `missing`.
 */
const DEFAULT_PROMPT_URL = new URL("../../prompts/assistant-behavior.md", import.meta.url);

/** The prompt is sent on every request, so its size is a standing cost: keep it short. */
export const MAX_SYSTEM_PROMPT_CHARS = 4_000;

const VERSION_PREFIX = "assistant-behavior@";
const VERSION_HASH_CHARS = 12;

export type SystemPromptErrorCode = "missing" | "unreadable" | "empty" | "too_large";

// Fixed texts: an error never quotes the path or the content, only says what is wrong.
const SYSTEM_PROMPT_ERROR_MESSAGES: Record<SystemPromptErrorCode, string> = {
  missing: "The system prompt file is missing. Ship the prompts directory with the build.",
  unreadable: "The system prompt file could not be read.",
  empty: "The system prompt file is empty.",
  too_large: `The system prompt file is longer than ${String(MAX_SYSTEM_PROMPT_CHARS)} characters.`,
};

export class SystemPromptError extends Error {
  readonly code: SystemPromptErrorCode;

  constructor(code: SystemPromptErrorCode) {
    super(SYSTEM_PROMPT_ERROR_MESSAGES[code]);
    this.name = "SystemPromptError";
    this.code = code;
  }
}

export interface LoadSystemPromptOptions {
  /** Tests point it at a temp file. */
  readonly fileUrl?: URL;
  /** Tests inject a failing reader. Returns the file as UTF-8 text. */
  readonly readFile?: (fileUrl: URL) => string;
}

/**
 * Reads the assistant behavior once, at composition. Line endings are normalized and the text is
 * trimmed, so the version id depends on content only. The id is the first 12 hex digits of the
 * SHA-256 of the text: it goes into the context log line and the message metadata.
 * Throws `SystemPromptError`, which the entry points report by code only.
 */
export function loadSystemPrompt(options: LoadSystemPromptOptions = {}): SystemPrompt {
  const { fileUrl = DEFAULT_PROMPT_URL, readFile = readUtf8 } = options;
  const text = normalize(readOrThrow(fileUrl, readFile));
  if (text === "") {
    throw new SystemPromptError("empty");
  }
  if (text.length > MAX_SYSTEM_PROMPT_CHARS) {
    throw new SystemPromptError("too_large");
  }
  return { text, versionId: `${VERSION_PREFIX}${hashPrefix(text)}` };
}

function readUtf8(fileUrl: URL): string {
  return readFileSync(fileUrl, "utf8");
}

function readOrThrow(fileUrl: URL, readFile: (fileUrl: URL) => string): string {
  try {
    return readFile(fileUrl);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    throw new SystemPromptError(code === "ENOENT" ? "missing" : "unreadable");
  }
}

function normalize(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").trim();
}

function hashPrefix(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, VERSION_HASH_CHARS);
}
