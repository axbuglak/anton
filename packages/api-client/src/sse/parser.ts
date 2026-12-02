import { StreamProtocolError } from "../errors.js";

/**
 * Bound on one line and on one whole frame, in UTF-16 code units (never more than the byte
 * count, so this is the stricter reading of 2 MiB). A server cannot make the client buffer more.
 */
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

const BYTE_ORDER_MARK = "﻿";
const DIGITS_ONLY = /^\d+$/;

/** One dispatched SSE frame. A field the frame did not carry is `null`. */
export interface SseFrame {
  readonly data: string | null;
  readonly id: string | null;
  readonly event: string | null;
  readonly retry: number | null;
}

export interface SseParser {
  /** Feeds decoded text. Returns the frames completed by it, in order. */
  push(text: string): SseFrame[];
}

interface FrameDraft {
  data: string | null;
  id: string | null;
  event: string | null;
  retry: number | null;
}

function emptyDraft(): FrameDraft {
  return { data: null, id: null, event: null, retry: null };
}

// Per the SSE spec, one space after the colon belongs to the syntax and is not part of the value.
function splitField(line: string): { field: string; value: string } {
  const colon = line.indexOf(":");
  if (colon === -1) {
    return { field: line, value: "" };
  }
  const rest = line.slice(colon + 1);
  return { field: line.slice(0, colon), value: rest.startsWith(" ") ? rest.slice(1) : rest };
}

function applyField(draft: FrameDraft, field: string, value: string): void {
  if (field === "data") {
    draft.data = draft.data === null ? value : `${draft.data}\n${value}`;
  } else if (field === "id") {
    // A NUL would make the id unusable as a header value, so the spec ignores such an id.
    draft.id = value.includes("\0") ? draft.id : value;
  } else if (field === "event") {
    draft.event = value;
  } else if (field === "retry" && DIGITS_ONLY.test(value) && Number.isSafeInteger(Number(value))) {
    draft.retry = Number(value);
  }
}

/** Incremental parser. A frame or line may arrive split across any number of `push` calls. */
export function createSseParser(): SseParser {
  let partialLine = "";
  let draft = emptyDraft();
  let draftSize = 0;
  let atStreamStart = true;
  // A CR at the end of a chunk may be the first half of a CRLF whose LF comes next.
  let skipLeadingLineFeed = false;

  // Comments, id-only and event-only frames carry nothing the client acts on.
  function dispatch(): SseFrame | null {
    const finished = draft;
    draft = emptyDraft();
    draftSize = 0;
    return finished.data === null && finished.retry === null ? null : finished;
  }

  function handleLine(line: string): SseFrame | null {
    if (line === "") {
      return dispatch();
    }
    draftSize += line.length;
    if (draftSize > MAX_FRAME_BYTES) {
      throw new StreamProtocolError();
    }
    if (!line.startsWith(":")) {
      const { field, value } = splitField(line);
      applyField(draft, field, value);
    }
    return null;
  }

  function prepare(text: string): string {
    let input = text;
    if (atStreamStart) {
      atStreamStart = false;
      input = input.startsWith(BYTE_ORDER_MARK) ? input.slice(1) : input;
    }
    if (skipLeadingLineFeed) {
      skipLeadingLineFeed = false;
      input = input.startsWith("\n") ? input.slice(1) : input;
    }
    return input;
  }

  function push(text: string): SseFrame[] {
    if (text === "") {
      return [];
    }
    const input = prepare(text);
    const frames: SseFrame[] = [];
    let lineStart = 0;
    for (let index = 0; index < input.length; index += 1) {
      const char = input[index];
      if (char !== "\n" && char !== "\r") {
        continue;
      }
      const frame = handleLine(partialLine + input.slice(lineStart, index));
      partialLine = "";
      if (frame !== null) {
        frames.push(frame);
      }
      if (char === "\r" && input[index + 1] === "\n") {
        index += 1;
      } else if (char === "\r" && index + 1 === input.length) {
        skipLeadingLineFeed = true;
      }
      lineStart = index + 1;
    }
    partialLine += input.slice(lineStart);
    if (partialLine.length > MAX_FRAME_BYTES) {
      throw new StreamProtocolError();
    }
    return frames;
  }

  return { push };
}
