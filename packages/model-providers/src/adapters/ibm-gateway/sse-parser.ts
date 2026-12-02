/** One dispatched Server-Sent Event. `data` is the `data:` lines joined with "\n". */
export interface SseMessage {
  readonly event?: string;
  readonly data: string;
}

export interface SseParser {
  /** Feeds the next chunk of the response body and returns the messages it completed. */
  push(bytes: Uint8Array): SseMessage[];
  /** Ends the stream. An event that never got its blank line is discarded. */
  end(): void;
}

/** Bounds buffering: a server that never sends a line end must not grow memory without limit. */
export const MAX_SSE_LINE_CHARS = 1024 * 1024;

/** Carries no stream content on purpose: the line may hold model output. */
export class SseLineTooLongError extends Error {
  constructor() {
    super("Server-sent event line exceeds the maximum length");
    this.name = "SseLineTooLongError";
  }
}

const CARRIAGE_RETURN = "\r";
const LINE_FEED = "\n";
const COMMENT_PREFIX = ":";
const FIELD_SEPARATOR = ":";
const OPTIONAL_VALUE_PADDING = " ";

/**
 * Incremental parser for the `text/event-stream` format. Chunk boundaries may fall anywhere,
 * including inside a multi-byte character or between the CR and LF of a line end.
 */
export function createSseParser(): SseParser {
  // The default decoder drops a leading BOM, as the format requires.
  const decoder = new TextDecoder("utf-8");
  let partialLine = "";
  let skipLeadingLineFeed = false;
  let eventName: string | undefined;
  let dataLines: string[] = [];

  function push(bytes: Uint8Array): SseMessage[] {
    const text = decoder.decode(bytes, { stream: true });
    if (text.length === 0) {
      return [];
    }
    const messages: SseMessage[] = [];
    let lineStart = skipLeadingLineFeed && text.startsWith(LINE_FEED) ? 1 : 0;
    skipLeadingLineFeed = false;

    for (;;) {
      const lineEnd = findLineEnd(text, lineStart);
      if (lineEnd === -1) {
        appendToPartialLine(text.slice(lineStart));
        return messages;
      }
      const line = takeLine(text.slice(lineStart, lineEnd));
      lineStart = lineEnd + lineEndLength(text, lineEnd);
      const message = processLine(line);
      if (message !== undefined) {
        messages.push(message);
      }
    }
  }

  function end(): void {
    partialLine = "";
    skipLeadingLineFeed = false;
    eventName = undefined;
    dataLines = [];
  }

  function appendToPartialLine(fragment: string): void {
    if (partialLine.length + fragment.length > MAX_SSE_LINE_CHARS) {
      throw new SseLineTooLongError();
    }
    partialLine += fragment;
  }

  /** Completes the buffered partial line with its tail and resets the buffer. */
  function takeLine(tail: string): string {
    const line = partialLine + tail;
    partialLine = "";
    if (line.length > MAX_SSE_LINE_CHARS) {
      throw new SseLineTooLongError();
    }
    return line;
  }

  /** A CR at the very end of a chunk may be the first half of CRLF, so the next LF is skipped. */
  function lineEndLength(text: string, lineEnd: number): number {
    if (text[lineEnd] === LINE_FEED) {
      return 1;
    }
    if (text[lineEnd + 1] === LINE_FEED) {
      return 2;
    }
    skipLeadingLineFeed = lineEnd + 1 === text.length;
    return 1;
  }

  function processLine(line: string): SseMessage | undefined {
    if (line.length === 0) {
      return dispatch();
    }
    if (line.startsWith(COMMENT_PREFIX)) {
      return undefined;
    }
    const separatorIndex = line.indexOf(FIELD_SEPARATOR);
    const field = separatorIndex === -1 ? line : line.slice(0, separatorIndex);
    const rawValue = separatorIndex === -1 ? "" : line.slice(separatorIndex + 1);
    const value = rawValue.startsWith(OPTIONAL_VALUE_PADDING) ? rawValue.slice(1) : rawValue;
    if (field === "data") {
      dataLines.push(value);
    } else if (field === "event") {
      eventName = value.length > 0 ? value : undefined;
    }
    // Other fields (id, retry) do not matter to this adapter.
    return undefined;
  }

  function dispatch(): SseMessage | undefined {
    const event = eventName;
    const lines = dataLines;
    eventName = undefined;
    dataLines = [];
    if (lines.length === 0) {
      return undefined;
    }
    const data = lines.join(LINE_FEED);
    return event === undefined ? { data } : { event, data };
  }

  return { push, end };
}

function findLineEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const character = text[index];
    if (character === LINE_FEED || character === CARRIAGE_RETURN) {
      return index;
    }
  }
  return -1;
}
