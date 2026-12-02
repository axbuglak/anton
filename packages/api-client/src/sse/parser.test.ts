import { describe, expect, it } from "vitest";
import { StreamProtocolError } from "../errors.js";
import { MAX_FRAME_BYTES, createSseParser } from "./parser.js";
import type { SseFrame } from "./parser.js";

function parseAll(...chunks: string[]): SseFrame[] {
  const parser = createSseParser();
  return chunks.flatMap((chunk) => parser.push(chunk));
}

function dataFrame(data: string, extra: Partial<SseFrame> = {}): SseFrame {
  return { data, id: null, event: null, retry: null, ...extra };
}

describe("createSseParser", () => {
  it("parses a server frame with id, event and data", () => {
    expect(parseAll('id: 7\nevent: run.started\ndata: {"a":1}\n\n')).toEqual([
      dataFrame('{"a":1}', { id: "7", event: "run.started" }),
    ]);
  });

  it("returns several frames from one chunk, in order", () => {
    expect(parseAll("data: a\n\ndata: b\n\n")).toEqual([dataFrame("a"), dataFrame("b")]);
  });

  it("completes a frame that is split at every possible position", () => {
    const text = "id: 1\nevent: x.y\ndata: hello\n\n";
    for (let cut = 1; cut < text.length; cut += 1) {
      expect(parseAll(text.slice(0, cut), text.slice(cut))).toEqual([
        dataFrame("hello", { id: "1", event: "x.y" }),
      ]);
    }
  });

  it("completes a frame fed one character at a time", () => {
    const text = "id: 1\r\ndata: a\r\ndata: b\r\n\r\n";
    expect(parseAll(...text.split(""))).toEqual([dataFrame("a\nb", { id: "1" })]);
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["CR", "\r"],
  ])("accepts %s line endings", (_name, eol) => {
    expect(parseAll(`id: 2${eol}data: x${eol}${eol}`)).toEqual([dataFrame("x", { id: "2" })]);
  });

  it("handles a CRLF split between chunks without a phantom blank line", () => {
    expect(parseAll("data: a\r", "\ndata: b\r\n\r", "\n")).toEqual([dataFrame("a\nb")]);
  });

  it("treats a CR at the end of a chunk as a line end even if no LF follows", () => {
    expect(parseAll("data: a\r", "\rdata: b\r\r")).toEqual([dataFrame("a"), dataFrame("b")]);
  });

  it("ignores comment lines such as heartbeats", () => {
    expect(parseAll(": ping\n\n", ": other\ndata: x\n\n")).toEqual([dataFrame("x")]);
  });

  it("joins multi-line data with a line feed", () => {
    expect(parseAll("data: one\ndata: two\ndata:\ndata: four\n\n")).toEqual([
      dataFrame("one\ntwo\n\nfour"),
    ]);
  });

  it("removes exactly one space after the colon", () => {
    expect(parseAll("data:  two spaces\n\n", "data:none\n\n")).toEqual([
      dataFrame(" two spaces"),
      dataFrame("none"),
    ]);
  });

  it("treats a field without a colon as that field with an empty value", () => {
    expect(parseAll("data\n\n")).toEqual([dataFrame("")]);
  });

  it("reads retry only when it is digits", () => {
    expect(parseAll("retry: 3000\n\n")).toEqual([
      { data: null, id: null, event: null, retry: 3000 },
    ]);
    expect(
      parseAll("retry: 3s\ndata: x\n\n", "retry: -5\ndata: y\n\n", "retry:\ndata: z\n\n"),
    ).toEqual([dataFrame("x"), dataFrame("y"), dataFrame("z")]);
  });

  it("ignores unknown fields", () => {
    expect(parseAll("foo: bar\ndata: x\n\n")).toEqual([dataFrame("x")]);
  });

  it("ignores an id that contains NUL", () => {
    expect(parseAll("id: a\0b\ndata: x\n\n")).toEqual([dataFrame("x")]);
  });

  it("drops frames that carry no data and no retry", () => {
    expect(parseAll("id: 3\nevent: x\n\n", "\n\n")).toEqual([]);
  });

  it("strips a byte order mark at the start of the stream only", () => {
    expect(parseAll("﻿data: a\n\n", "﻿data: b\n\n")).toEqual([
      dataFrame("a"),
      // The second mark is part of an unknown field name, so that line carries nothing.
    ]);
  });

  it("keeps an incomplete frame buffered until it completes", () => {
    const parser = createSseParser();

    expect(parser.push("data: pending\n")).toEqual([]);
    expect(parser.push("\n")).toEqual([dataFrame("pending")]);
  });

  it("throws StreamProtocolError for one line over the limit", () => {
    const parser = createSseParser();

    expect(() => parser.push(`data: ${"x".repeat(MAX_FRAME_BYTES)}`)).toThrow(StreamProtocolError);
  });

  it("throws when an unterminated line grows past the limit across chunks", () => {
    const parser = createSseParser();
    const chunk = "x".repeat(MAX_FRAME_BYTES / 2);

    parser.push(chunk);
    expect(() => parser.push(`${chunk}xx`)).toThrow(StreamProtocolError);
  });

  it("throws when many short lines add up to a frame over the limit", () => {
    const parser = createSseParser();
    const line = `data: ${"x".repeat(1000)}\n`;
    const lines = Math.ceil(MAX_FRAME_BYTES / 1000) + 2;

    expect(() => parser.push(line.repeat(lines))).toThrow(StreamProtocolError);
  });

  it("accepts a frame just under the limit", () => {
    const body = "x".repeat(MAX_FRAME_BYTES - 100);

    expect(parseAll(`data: ${body}\n\n`)).toEqual([dataFrame(body)]);
  });

  it("does not carry the size of one frame over to the next", () => {
    const big = `data: ${"x".repeat(MAX_FRAME_BYTES - 100)}\n\n`;

    expect(parseAll(big, big, big)).toHaveLength(3);
  });
});
