import {
  AuditError,
  DEFAULT_AUDIT_LIST_LIMIT,
  validateAuditQuery,
  validateNewAuditEvent,
  type AuditEvent,
  type AuditFailureReporter,
  type AuditLog,
  type AuditPage,
  type AuditQuery,
  type AuditRetention,
  type NewAuditEvent,
} from "../audit.js";
import type { Clock, IdGenerator } from "../ports.js";

/** The newest cutoff a prune accepts, relative to the injected clock. */
export const MIN_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

export interface InMemoryAuditLogDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Told the error code and event type of a failed telemetry write. Never the content. */
  readonly onFailure?: AuditFailureReporter;
}

// Same opaque format as the SQLite log: base64url of {"s":seq}. Written by hand because the
// domain has no Node types.
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function b64urlEncode(text: string): string {
  let bits = "";
  for (let index = 0; index < text.length; index += 1) {
    bits += text.charCodeAt(index).toString(2).padStart(8, "0");
  }
  let out = "";
  for (let index = 0; index < bits.length; index += 6) {
    out += B64.charAt(parseInt(bits.slice(index, index + 6).padEnd(6, "0"), 2));
  }
  return out;
}

function b64urlDecode(text: string): string {
  let bits = "";
  for (const char of text) {
    const value = B64.indexOf(char);
    if (value < 0) throw new AuditError("invalid_query");
    bits += value.toString(2).padStart(6, "0");
  }
  let out = "";
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    out += String.fromCharCode(parseInt(bits.slice(index, index + 8), 2));
  }
  return out;
}

function encodeCursor(seq: number): string {
  return b64urlEncode(JSON.stringify({ s: seq }));
}

function parseCursor(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(b64urlDecode(raw));
    const seq = (parsed as { s?: unknown } | null)?.s;
    if (typeof seq === "number" && Number.isInteger(seq) && seq >= 1) return seq;
  } catch {
    // Falls through to the fixed error.
  }
  throw new AuditError("invalid_query");
}

/** The reference implementation the SQLite log is checked against by one shared contract test. */
export function createInMemoryAuditLog(deps: InMemoryAuditLogDeps): AuditLog & AuditRetention {
  const events: AuditEvent[] = [];
  let lastSeq = 0;

  function record(input: NewAuditEvent): void {
    const valid = validateNewAuditEvent(input);
    lastSeq += 1;
    events.push({
      id: deps.ids.next("aud"),
      seq: lastSeq,
      occurredAt: deps.clock.now().toISOString(),
      type: valid.type,
      actor: valid.actor,
      resourceType: valid.resourceType,
      resourceId: valid.resourceId,
      runId: valid.runId,
      metadata: valid.metadata,
    });
  }

  function recordTelemetry(input: NewAuditEvent): void {
    try {
      record(input);
    } catch (error) {
      const code = error instanceof AuditError ? error.code : "write_failed";
      deps.onFailure?.(code, input.type);
    }
  }

  function list(query: AuditQuery): AuditPage {
    validateAuditQuery(query);
    const limit = query.limit ?? DEFAULT_AUDIT_LIST_LIMIT;
    const descending = query.order === "desc";
    const after = parseCursor(query.cursor);
    const matching = events.filter(
      (event) =>
        (query.runId === undefined || event.runId === query.runId) &&
        (query.type === undefined || event.type === query.type) &&
        (query.from === undefined || event.occurredAt >= query.from) &&
        (query.to === undefined || event.occurredAt <= query.to) &&
        (after === undefined || (descending ? event.seq < after : event.seq > after)),
    );
    // Ordered by seq alone, like the SQLite log (monotonic, so skew cannot skip rows).
    const ordered = [...matching].sort((a, b) => (descending ? b.seq - a.seq : a.seq - b.seq));
    const items = ordered.slice(0, limit);
    const hasMore = ordered.length > limit;
    const last = items.at(-1);
    return {
      items: items.map((event) => ({ ...event })),
      unreadable: [],
      hasMore,
      nextCursor: hasMore && last !== undefined ? encodeCursor(last.seq) : null,
    };
  }

  function prune(olderThan: string): number {
    const cutoff = Date.parse(olderThan);
    if (
      Number.isNaN(cutoff) ||
      new Date(cutoff).toISOString() !== olderThan ||
      cutoff > deps.clock.now().getTime() - MIN_PRUNE_AGE_MS
    ) {
      throw new AuditError("invalid_query");
    }
    const keep = events.filter((event) => event.occurredAt >= olderThan);
    const removed = events.length - keep.length;
    events.splice(0, events.length, ...keep);
    return removed;
  }

  return { record, recordTelemetry, list, prune };
}
