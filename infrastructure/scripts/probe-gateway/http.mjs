import { performance } from "node:perf_hooks";
import { TextDecoder } from "node:util";

export const MAX_BODY_BYTES = 256 * 1024;

/** A short, secret-free reason for a request that never produced a response. */
export function describeFailure(error, timeoutMs) {
  if (error?.name === "TimeoutError") {
    return `timed out after ${timeoutMs} ms`;
  }
  // The code (ECONNREFUSED, ENOTFOUND, ...) says enough, and the message could carry a URL.
  return String(error?.cause?.code ?? error?.name ?? "request failed");
}

/** Reads the body up to MAX_BODY_BYTES and cancels the rest, so a hostile body cannot fill memory. */
export async function readBody(response, startedAt) {
  if (response.body === null) {
    return { text: "", truncated: false, firstChunkMs: undefined };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let firstChunkMs;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return { text: text + decoder.decode(), truncated: false, firstChunkMs };
    }
    firstChunkMs ??= Math.round(performance.now() - startedAt);
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (bytes >= MAX_BODY_BYTES) {
      await reader.cancel();
      return { text, truncated: true, firstChunkMs };
    }
  }
}

/**
 * Sends one request and never throws: a network failure comes back as `error`. Redirects are not
 * followed, so the key cannot be forwarded to another host.
 */
export async function sendRequest({ url, method, headers, body, timeoutMs }) {
  const startedAt = performance.now();
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { text, truncated, firstChunkMs } = await readBody(response, startedAt);
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      contentType: response.headers.get("content-type") ?? undefined,
      text,
      truncated,
      firstChunkMs,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    return {
      error: describeFailure(error, timeoutMs),
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }
}
