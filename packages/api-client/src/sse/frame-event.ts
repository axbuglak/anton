import { parseAntonEvent } from "@anton/shared";
import type { AntonEvent } from "@anton/shared";
import { StreamProtocolError } from "../errors.js";
import type { SseFrame } from "./parser.js";

/**
 * What a frame means to the reader. `skipped` is an event this build does not understand
 * (ADR-0014 asks to skip it, so a newer server does not break an older client). It still
 * carries its `seq`, because the next event is numbered after it: forgetting it would look
 * like a gap.
 */
export type FrameContent =
  | { readonly kind: "none" }
  | { readonly kind: "event"; readonly event: AntonEvent }
  | { readonly kind: "skipped"; readonly seq: number | null };

const NO_CONTENT: FrameContent = { kind: "none" };
const DIGITS_ONLY = /^\d+$/;

function asSeq(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function seqOfFrameId(id: string | null): number | null {
  return id !== null && DIGITS_ONLY.test(id) ? asSeq(Number(id)) : null;
}

function seqOfJson(json: unknown): number | null {
  if (typeof json !== "object" || json === null) {
    return null;
  }
  return asSeq((json as { seq?: unknown }).seq);
}

/**
 * An approval event whose payload does not validate is skipped, not fatal: it only announces a
 * pause, and a stream that dies on it would hide the run's real end. The server cleans the summary
 * before publishing, so this is a second line of defence (ADR-0039).
 */
function isApprovalFrame(json: unknown): boolean {
  if (typeof json !== "object" || json === null) return false;
  const { type } = json as { type?: unknown };
  return type === "approval.required" || type === "approval.decided";
}

/**
 * Classifies one frame: no data (a `retry:` hint), a known event, or one to skip. Garbage is a
 * protocol error with a fixed message: the data itself is never echoed.
 */
export function contentOfFrame(frame: SseFrame): FrameContent {
  if (frame.data === null) {
    return NO_CONTENT;
  }
  let json: unknown;
  try {
    json = JSON.parse(frame.data);
  } catch {
    throw new StreamProtocolError();
  }
  const parsed = parseAntonEvent(json);
  if (parsed.ok) {
    return { kind: "event", event: parsed.event };
  }
  if (parsed.reason === "malformed" && !isApprovalFrame(json)) {
    throw new StreamProtocolError();
  }
  return { kind: "skipped", seq: seqOfJson(json) ?? seqOfFrameId(frame.id) };
}
