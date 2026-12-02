import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createSseParser,
  MAX_SSE_LINE_CHARS,
  SseLineTooLongError,
  type SseMessage,
} from "./sse-parser.js";

const encoder = new TextEncoder();

const STREAM_FIXTURE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "fixtures", "openai-stream.sse"),
);

/** Feeds the chunks one by one, then ends the stream, and returns every message in order. */
function parseChunks(chunks: readonly Uint8Array[]): SseMessage[] {
  const parser = createSseParser();
  const messages = chunks.flatMap((chunk) => parser.push(chunk));
  parser.end();
  return messages;
}

function parseText(text: string): SseMessage[] {
  return parseChunks([encoder.encode(text)]);
}

function splitAt(bytes: Uint8Array, offset: number): Uint8Array[] {
  return [bytes.subarray(0, offset), bytes.subarray(offset)];
}

describe("createSseParser with the sanitized gateway stream (P1-03 fixture)", () => {
  const expected = parseChunks([STREAM_FIXTURE]);

  it("parses the unsplit stream into data messages ending with [DONE]", () => {
    expect(expected).toHaveLength(3);
    expect(expected[0]?.data).toContain('"content":"pong"');
    expect(expected[2]).toEqual({ data: "[DONE]" });
  });

  it("gives identical messages when the stream is split at every byte offset", () => {
    for (let offset = 0; offset <= STREAM_FIXTURE.length; offset += 1) {
      expect(parseChunks(splitAt(STREAM_FIXTURE, offset))).toEqual(expected);
    }
  });

  it("gives identical messages when the stream arrives one byte at a time", () => {
    const singleBytes = Array.from(STREAM_FIXTURE, (byte) => Uint8Array.of(byte));
    expect(parseChunks(singleBytes)).toEqual(expected);
  });
});

// The inputs below are synthetic, not gateway samples.
describe("createSseParser with synthetic input", () => {
  it("accepts CRLF line ends", () => {
    expect(parseText("data: a\r\n\r\ndata: b\r\n\r\n")).toEqual([{ data: "a" }, { data: "b" }]);
  });

  it("accepts lone CR line ends", () => {
    expect(parseText("data: a\r\rdata: b\r\r")).toEqual([{ data: "a" }, { data: "b" }]);
  });

  it("treats a CR at the end of one chunk and an LF at the start of the next as one line end", () => {
    const parser = createSseParser();
    const messages = [
      ...parser.push(encoder.encode("data: a\r")),
      ...parser.push(encoder.encode("\ndata: b\r\n\r")),
      ...parser.push(encoder.encode("\n")),
    ];
    expect(messages).toEqual([{ data: "a\nb" }]);
  });

  it("does not skip anything after a trailing CR when the next chunk does not start with LF", () => {
    const parser = createSseParser();
    const messages = [
      ...parser.push(encoder.encode("data: a\r")),
      ...parser.push(encoder.encode("\n\ndata: b\n\n")),
    ];
    expect(messages).toEqual([{ data: "a" }, { data: "b" }]);

    const lonePair = createSseParser();
    const loneMessages = [
      ...lonePair.push(encoder.encode("data: a\r")),
      ...lonePair.push(encoder.encode("\rdata: b\r\r")),
    ];
    expect(loneMessages).toEqual([{ data: "a" }, { data: "b" }]);
  });

  it("decodes a two-byte character split across chunks", () => {
    const bytes = encoder.encode("data: café\n\n");
    const splitInsideCharacter = bytes.indexOf(0xc3) + 1;
    expect(parseChunks(splitAt(bytes, splitInsideCharacter))).toEqual([{ data: "café" }]);
  });

  it("decodes a four-byte emoji split at every offset", () => {
    const bytes = encoder.encode("data: \u{1F600}\n\n");
    for (let offset = 0; offset <= bytes.length; offset += 1) {
      expect(parseChunks(splitAt(bytes, offset))).toEqual([{ data: "\u{1F600}" }]);
    }
  });

  it("ignores comment lines such as keep-alives", () => {
    expect(parseText(": keep-alive\n\ndata: a\n: another\n\n")).toEqual([{ data: "a" }]);
  });

  it("joins multi-line data with a line feed", () => {
    expect(parseText("data: one\ndata: two\ndata:\ndata: four\n\n")).toEqual([
      { data: "one\ntwo\n\nfour" },
    ]);
  });

  it("drops a leading byte order mark", () => {
    expect(parseText("﻿data: a\n\n")).toEqual([{ data: "a" }]);
  });

  it("accepts a field without a space after the colon and strips only one space", () => {
    expect(parseText("data:a\n\ndata:  b\n\n")).toEqual([{ data: "a" }, { data: " b" }]);
  });

  it("reports the event field and does not carry it into the next message", () => {
    expect(parseText("event: ping\ndata: a\n\ndata: b\n\n")).toEqual([
      { event: "ping", data: "a" },
      { data: "b" },
    ]);
  });

  it("ignores unknown fields", () => {
    expect(parseText("id: 7\nretry: 100\nunknown: x\ndata: a\n\n")).toEqual([{ data: "a" }]);
  });

  it("dispatches nothing for blank lines only", () => {
    expect(parseText("\n\n\r\n\r\n")).toEqual([]);
  });

  it("does not dispatch a message without data lines", () => {
    expect(parseText("event: ping\n\n")).toEqual([]);
  });

  it("discards an event that is unterminated at the end of the stream", () => {
    const parser = createSseParser();
    expect(parser.push(encoder.encode("data: a\n\ndata: b\n"))).toEqual([{ data: "a" }]);
    parser.end();
    // Nothing of the discarded event leaks into a later message.
    expect(parser.push(encoder.encode("data: c\n\n"))).toEqual([{ data: "c" }]);
  });

  it("discards a partial last line at the end of the stream", () => {
    expect(parseText("data: a\n\ndata: b")).toEqual([{ data: "a" }]);
  });

  it("passes data: [DONE] through as a normal message", () => {
    expect(parseText("data: [DONE]\n\n")).toEqual([{ data: "[DONE]" }]);
  });

  it("throws SseLineTooLongError for a line without end that exceeds the limit", () => {
    const parser = createSseParser();
    const chunk = encoder.encode("a".repeat(MAX_SSE_LINE_CHARS / 2));
    parser.push(chunk);
    expect(() => parser.push(chunk)).not.toThrow();
    expect(() => parser.push(encoder.encode("a"))).toThrow(SseLineTooLongError);
  });

  it("throws SseLineTooLongError for a long line within a single chunk, without its content", () => {
    const parser = createSseParser();
    const longLine = encoder.encode(`data: ${"secret".repeat(MAX_SSE_LINE_CHARS)}\n\n`);
    try {
      parser.push(longLine);
      expect.unreachable("expected SseLineTooLongError");
    } catch (error) {
      expect(error).toBeInstanceOf(SseLineTooLongError);
      expect((error as Error).message).not.toContain("secret");
    }
  });

  it("accepts a line of exactly the maximum length", () => {
    const data = "a".repeat(MAX_SSE_LINE_CHARS - "data: ".length);
    expect(parseText(`data: ${data}\n\n`)).toEqual([{ data }]);
  });
});
