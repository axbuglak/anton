import { MAX_LAST_EVENT_ID_DIGITS } from "./sse-constants.js";

export type LastEventIdResult = { ok: true; afterSeq: number } | { ok: false };

const NO_EVENTS_SEEN = 0;
const DIGITS_ONLY = new RegExp(`^\\d{1,${String(MAX_LAST_EVENT_ID_DIGITS)}}$`);

/** Absent means "from the start". Anything but plain decimal digits is rejected, not guessed at. */
export function parseLastEventId(header: string | string[] | undefined): LastEventIdResult {
  if (header === undefined) {
    return { ok: true, afterSeq: NO_EVENTS_SEEN };
  }
  if (typeof header !== "string" || !DIGITS_ONLY.test(header)) {
    return { ok: false };
  }
  const afterSeq = Number(header);
  return Number.isSafeInteger(afterSeq) ? { ok: true, afterSeq } : { ok: false };
}
