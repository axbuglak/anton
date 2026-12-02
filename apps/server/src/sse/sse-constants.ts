/** Below typical proxy idle timeouts (often 30 to 60 s), so a quiet run keeps its connection. */
export const HEARTBEAT_INTERVAL_MS = 15_000;

/** Sent as the SSE `retry:` field. Browsers wait this long before reconnecting. */
export const SSE_RETRY_MS = 3_000;

/** One personal user: a handful of tabs and clients is normal, 32 is a hard ceiling. */
export const MAX_SSE_CONNECTIONS = 32;

/**
 * Per connection, for live frames queued while the socket is blocked. A client that falls
 * further behind is dropped and resumes via Last-Event-ID. Replay frames are exempt: they are
 * already in memory and bounded by the bus caps.
 */
export const MAX_PENDING_WRITE_BYTES = 262_144;

/** Digits of a `Last-Event-ID`. 15 digits always fit a safe integer. */
export const MAX_LAST_EVENT_ID_DIGITS = 15;

/**
 * Heartbeat ticks in a row that may find the socket still blocked. Then the client is not
 * reading (or the connection is half-open) and is dropped, which frees its slot. At the default
 * interval that is about a minute.
 */
export const MAX_BLOCKED_HEARTBEAT_TICKS = 4;
