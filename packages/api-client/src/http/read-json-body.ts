import { abortable } from "../abortable.js";
import { UnexpectedResponseError } from "../errors.js";

/** Above the largest legal answer: a messages page of 200 messages with 100,000 characters each. */
export const MAX_RESPONSE_BODY_BYTES = 32 * 1024 * 1024;

/** Reads at most MAX_RESPONSE_BODY_BYTES, so a misbehaving server cannot exhaust memory. */
async function readBoundedText(response: Response, signal: AbortSignal): Promise<string> {
  if (response.body === null) {
    throw new UnexpectedResponseError(response.status, "invalid_body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let received = 0;
  try {
    for (;;) {
      const chunk = await abortable(() => reader.read(), signal);
      if (chunk.done) {
        return text + decoder.decode();
      }
      received += chunk.value.byteLength;
      if (received > MAX_RESPONSE_BODY_BYTES) {
        throw new UnexpectedResponseError(response.status, "invalid_body");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Parses a bounded JSON body. The body text is never echoed into the error. */
export async function readJsonBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const text = await readBoundedText(response, signal);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UnexpectedResponseError(response.status, "invalid_body");
  }
}
