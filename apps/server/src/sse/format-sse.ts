import type { AntonEvent } from "@anton/domain";

export class SseFormatError extends Error {
  constructor(message: string) {
    super(message);
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
  }
}

const SAFE_COMMENT = /^[A-Za-z0-9 _.:-]{0,100}$/;
// Valid inside JSON strings, but they are line terminators for older parsers.
const LINE_SEPARATOR = /\u2028/g;
const PARAGRAPH_SEPARATOR = /\u2029/g;
const RAW_LINE_BREAK = /[\r\n]/;
// The bus validates events, but the type and seq are written outside the JSON string, so they
// are checked again here. Dotted lower-case words, like `run.started`.
const SAFE_EVENT_TYPE = /^[a-z]+(\.[a-z]+)*$/;

/**
 * One SSE frame. Model text only ever appears inside the JSON string on the `data:` line,
 * where JSON.stringify has escaped every line break, so text cannot forge another field.
 */
export function formatSseEvent(event: AntonEvent): string {
  if (!SAFE_EVENT_TYPE.test(event.type) || !Number.isSafeInteger(event.seq) || event.seq < 1) {
    throw new SseFormatError("The event has an invalid type or seq.");
  }
  const json = JSON.stringify(event)
    .replace(LINE_SEPARATOR, "\\u2028")
    .replace(PARAGRAPH_SEPARATOR, "\\u2029");
  if (RAW_LINE_BREAK.test(json)) {
    throw new SseFormatError("The event JSON contains a raw line break.");
  }
  return `id: ${String(event.seq)}\nevent: ${event.type}\ndata: ${json}\n\n`;
}

/** A comment line. Clients ignore it, so it keeps proxies and idle timers awake. */
export function formatSseComment(text: string): string {
  if (!SAFE_COMMENT.test(text)) {
    throw new SseFormatError("The SSE comment has characters outside the safe set.");
  }
  return `: ${text}\n\n`;
}

export function formatSseRetry(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new SseFormatError("The SSE retry value must be a non-negative integer.");
  }
  return `retry: ${String(milliseconds)}\n\n`;
}
