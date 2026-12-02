import http from "node:http";
import { parseAntonEvent } from "@anton/shared";
import type { AntonEvent } from "@anton/shared";

// Test-only SSE clients and a wire parser written from the SSE spec, independent of the server's
// formatter. They split lines on CR, LF and CRLF like a browser does, so an injected line break
// shows up as an extra frame instead of passing unnoticed.

export interface SseFrame {
  readonly id: string | undefined;
  readonly event: string | undefined;
  readonly data: string | undefined;
  readonly retry: number | undefined;
  readonly comment: string | undefined;
}

interface FrameDraft {
  id?: string;
  event?: string;
  dataLines: string[];
  retry?: number;
  comment?: string;
  touched: boolean;
}

const LINE_TERMINATOR = /\r\n|\r|\n/;

function freshDraft(): FrameDraft {
  return { dataLines: [], touched: false };
}

function applyLine(draft: FrameDraft, line: string): void {
  draft.touched = true;
  if (line.startsWith(":")) {
    draft.comment = line.slice(1).replace(/^ /, "");
    return;
  }
  const colon = line.indexOf(":");
  const field = colon === -1 ? line : line.slice(0, colon);
  const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
  if (field === "id") draft.id = value;
  else if (field === "event") draft.event = value;
  else if (field === "data") draft.dataLines.push(value);
  else if (field === "retry") draft.retry = Number(value);
}

function toFrame(draft: FrameDraft): SseFrame {
  return {
    id: draft.id,
    event: draft.event,
    data: draft.dataLines.length === 0 ? undefined : draft.dataLines.join("\n"),
    retry: draft.retry,
    comment: draft.comment,
  };
}

/** Complete frames only: a trailing partial line or frame is ignored until more bytes arrive. */
export function parseSseWire(text: string): SseFrame[] {
  const lines = text.split(LINE_TERMINATOR);
  lines.pop();
  const frames: SseFrame[] = [];
  let draft = freshDraft();
  for (const line of lines) {
    if (line !== "") {
      applyLine(draft, line);
      continue;
    }
    if (draft.touched) frames.push(toFrame(draft));
    draft = freshDraft();
  }
  return frames;
}

/** The event frames, each payload validated by the shared contract and checked against its envelope. */
export function parseWireEvents(text: string): AntonEvent[] {
  return parseSseWire(text)
    .filter((frame) => frame.comment === undefined && frame.retry === undefined)
    .map((frame) => {
      if (frame.data === undefined) throw new Error("An event frame has no data line.");
      const parsed = parseAntonEvent(JSON.parse(frame.data));
      if (!parsed.ok) throw new Error(`An event payload is not valid: ${parsed.reason}`);
      if (frame.id !== String(parsed.event.seq) || frame.event !== parsed.event.type) {
        throw new Error("A frame's id or event field does not match its payload.");
      }
      return parsed.event;
    });
}

export interface ClientHead {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
}

export interface SseClient {
  /** Rejects when the connection ends before any response. */
  readonly head: Promise<ClientHead>;
  readonly ended: Promise<void>;
  text(): string;
  /** True when the response body ended normally, false for an abort or a reset. */
  endedCleanly(): boolean;
  abort(): void;
}

export type ConnectSseClient = (
  port: number,
  runId: string,
  headers?: Record<string, string>,
) => SseClient;

class ClientRecorder {
  readonly head: Promise<ClientHead>;
  readonly ended: Promise<void>;
  private received = "";
  private clean = false;
  private hasHead = false;
  private resolveHead: (head: ClientHead) => void = () => undefined;
  private rejectHead: (reason: Error) => void = () => undefined;
  private resolveEnded: () => void = () => undefined;

  constructor() {
    this.head = new Promise((resolve, reject) => {
      this.resolveHead = resolve;
      this.rejectHead = reject;
    });
    // An aborted test may never await the head.
    this.head.catch(() => undefined);
    this.ended = new Promise((resolve) => {
      this.resolveEnded = resolve;
    });
  }

  setHead(head: ClientHead): void {
    this.hasHead = true;
    this.resolveHead(head);
  }

  append(chunk: string): void {
    this.received += chunk;
  }

  finishCleanly(): void {
    this.clean = true;
    this.finish();
  }

  finish(): void {
    if (!this.hasHead) this.rejectHead(new Error("The connection ended before a response."));
    this.resolveEnded();
  }

  toClient(abort: () => void): SseClient {
    return {
      head: this.head,
      ended: this.ended,
      text: () => this.received,
      endedCleanly: () => this.clean,
      abort,
    };
  }
}

function eventsUrl(port: number, runId: string): string {
  return `http://127.0.0.1:${String(port)}/runs/${runId}/events`;
}

function nodeHttpClient(readDelayMs: number): ConnectSseClient {
  return (port, runId, headers = {}) => {
    const recorder = new ClientRecorder();
    const request = http.get(eventsUrl(port, runId), { headers, agent: false }, (incoming) => {
      recorder.setHead({ status: incoming.statusCode ?? 0, headers: incoming.headers });
      incoming.setEncoding("utf8");
      if (readDelayMs > 0) {
        incoming.pause();
        setTimeout(() => incoming.resume(), readDelayMs);
      }
      incoming.on("data", (chunk: string) => {
        recorder.append(chunk);
      });
      incoming.on("end", () => {
        recorder.finishCleanly();
      });
      incoming.on("close", () => {
        recorder.finish();
      });
    });
    request.on("error", () => {
      recorder.finish();
    });
    request.on("close", () => {
      recorder.finish();
    });
    return recorder.toClient(() => request.destroy());
  };
}

export const connectWithNodeHttp: ConnectSseClient = nodeHttpClient(0);

/** Reads nothing for `delayMs` after the head, then reads normally: a slow but live client. */
export function connectWithDelayedRead(delayMs: number): ConnectSseClient {
  return nodeHttpClient(delayMs);
}

async function readFetchBody(
  recorder: ClientRecorder,
  url: string,
  init: RequestInit,
): Promise<void> {
  try {
    const response = await fetch(url, init);
    recorder.setHead({ status: response.status, headers: Object.fromEntries(response.headers) });
    if (response.body === null) throw new Error("The response has no body.");
    const decoder = new TextDecoder();
    // The DOM and undici typings leave the chunk type open, so it is pinned here.
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      recorder.append(decoder.decode(chunk.value, { stream: true }));
    }
    recorder.finishCleanly();
  } catch {
    recorder.finish();
  }
}

/** The standards client: global `fetch` reading the body as a stream. */
export const connectWithFetch: ConnectSseClient = (port, runId, headers = {}) => {
  const recorder = new ClientRecorder();
  const controller = new AbortController();
  void readFetchBody(recorder, eventsUrl(port, runId), { headers, signal: controller.signal });
  return recorder.toClient(() => {
    controller.abort();
  });
};
