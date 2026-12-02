import { performance } from "node:perf_hooks";
import { TextDecoder } from "node:util";
import { describeFailure, readBody } from "./http.mjs";

const DONE_SENTINEL = "[DONE]";

/** The abort cuts the chunk anywhere, so what follows the last line or word break is a fragment. */
export function dropTrailingPartialToken(text) {
  if (/\s$/.test(text)) return text;
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline >= 0) return text.slice(0, lastNewline + 1);
  return text.replace(/\S*$/, "");
}

/**
 * Opens a streaming request, reads the first chunk and then aborts the connection from the
 * client side, the way a user pressing Ctrl-C would. Never throws: a failure comes back as
 * `error`. Redirects are not followed, so the key cannot be forwarded to another host.
 *
 * A non-2xx answer is read with the same byte cap as every other probe request, and nothing is
 * aborted. A first chunk that already holds the whole answer is not aborted either: that abort
 * would prove nothing.
 */
export async function sendAndAbortAfterFirstChunk({ url, method, headers, body, timeoutMs }) {
  const startedAt = performance.now();
  const elapsedMs = () => Math.round(performance.now() - startedAt);
  const abortController = new globalThis.AbortController();
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const common = {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      contentType: response.headers.get("content-type") ?? undefined,
    };
    if (response.status < 200 || response.status >= 300 || response.body === null) {
      const { text, truncated } = await readBody(response, startedAt);
      return { ...common, text, truncated, latencyMs: elapsedMs(), aborted: false };
    }

    const { done, value } = await response.body.getReader().read();
    const firstChunkMs = elapsedMs();
    const decoder = new TextDecoder();
    // `stream: true` and no flush: bytes of a character cut by the chunk edge are dropped.
    const firstChunk = done ? "" : decoder.decode(value, { stream: true });
    if (done || firstChunk.includes(DONE_SENTINEL)) {
      return { ...common, text: firstChunk, firstChunkMs, latencyMs: firstChunkMs, aborted: false };
    }
    abortController.abort();
    return {
      ...common,
      text: dropTrailingPartialToken(firstChunk),
      firstChunkMs,
      latencyMs: elapsedMs(),
      aborted: true,
    };
  } catch (error) {
    return { error: describeFailure(error, timeoutMs), latencyMs: elapsedMs(), aborted: false };
  }
}
