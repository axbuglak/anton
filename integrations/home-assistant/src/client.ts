import { z } from "zod";
import { HomeAssistantError } from "./errors.js";
import { systemScheduler } from "./socket.js";
import type { Scheduler, SocketFactory, SocketLike } from "./socket.js";
import { cleanText } from "./sanitize.js";
import { MAX_STATE_CHARS, shapeState } from "./state.js";
import type { HaEntityView } from "./state.js";

// The Home Assistant WebSocket API, as far as it is used here. Every protocol detail below is
// from memory of the developer docs and needs re-verification against the current ones (ADR-0058):
// auth_required, auth, auth_ok and auth_invalid; subscribe_events with event_type state_changed;
// call_service with domain, service, service_data and target.entity_id; get_states; ping and pong.

export const MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_PENDING = 16;
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_PING_INTERVAL_MS = 30_000;
const CLOSE_NORMAL = 1000;
// Node's WebSocket.close() accepts only 1000 and 3000-4999 and THROWS on anything else.
const CLOSE_TOO_BIG = 4001;
const CLOSE_PROTOCOL = 4000;

export type HaConnectionState =
  "stopped" | "connecting" | "connected" | "reconnecting" | "auth_failed";

export interface HaStateChange {
  readonly entityId: string;
  readonly oldState: string | null;
  readonly newState: string | null;
  /** From Home Assistant, kept only to build a deterministic event id. */
  readonly lastUpdated: string;
  readonly contextId: string;
  readonly occurredAt: string;
}

export interface HaClientOptions {
  readonly url: string;
  /** Sent in the auth message only. Never logged, never in an error. */
  readonly token: string;
  readonly createSocket: SocketFactory;
  /** Entities nothing else may see: anything else is dropped before it is parsed further. */
  readonly acceptEntity: (entityId: string) => boolean;
  readonly scheduler?: Scheduler;
  readonly now?: () => Date;
  readonly requestTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly maxPending?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly pingIntervalMs?: number;
  /** Failure class and closed code only. */
  readonly onFailure?: (code: HomeAssistantError["code"]) => void;
}

export interface HaClientStatus {
  readonly state: HaConnectionState;
  readonly failedAttempts: number;
  readonly inFlight: number;
}

export interface HaClient {
  start(): void;
  /** Closes the socket, cancels every timer and rejects what is pending. Idempotent. */
  stop(): void;
  status(): HaClientStatus;
  /** The last known view of an allowed entity, or undefined. Never reaches Home Assistant. */
  getState(entityId: string): HaEntityView | undefined;
  callService(call: {
    readonly domain: string;
    readonly service: string;
    readonly entityId: string;
    readonly data: Readonly<Record<string, unknown>>;
  }): Promise<void>;
  onStateChange(listener: (change: HaStateChange) => void): () => void;
  /** Sockets that are open right now (for leak checks). */
  openSockets(): number;
}

const frameSchema = z.looseObject({ type: z.string().max(64), id: z.number().int().optional() });
const resultSchema = z.looseObject({
  id: z.number().int(),
  success: z.boolean(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.string().max(64).optional() }).optional(),
});
const eventSchema = z.looseObject({
  event: z.looseObject({
    event_type: z.string().max(64),
    data: z.looseObject({ entity_id: z.string().max(128) }),
  }),
});
const stateObjectSchema = z.looseObject({
  state: z.union([z.string(), z.number(), z.boolean()]).transform(String),
  last_updated: z.string().max(64).optional(),
  context: z.looseObject({ id: z.string().max(64).nullish() }).optional(),
});

/** Maps Home Assistant's own error code onto the closed set. The message text is never read. */
function codeOfFailure(
  error: { readonly code?: string | undefined } | undefined,
): HomeAssistantError["code"] {
  switch (error?.code) {
    case "unauthorized":
      return "auth_failed";
    case "timeout":
      return "timeout";
    default:
      return "bad_response";
  }
}

interface Pending {
  /** The frame type that may settle this request. */
  readonly expects: "result" | "pong";
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: HomeAssistantError) => void;
  readonly cancelTimer: () => void;
}

/** Closes with `code`; if the socket refuses that code, a plain normal close is the fallback. */
function closeSocket(target: SocketLike, code: number): void {
  try {
    target.close(code);
    return;
  } catch {
    // An invalid code or a socket that is already closing: try the one code that always works.
  }
  try {
    target.close(CLOSE_NORMAL);
  } catch {
    // Already closed: nothing left to release.
  }
}

export function createHaClient(options: HaClientOptions): HaClient {
  const scheduler = options.scheduler ?? systemScheduler;
  const now = options.now ?? (() => new Date());
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;

  let state: HaConnectionState = "stopped";
  let socket: SocketLike | undefined;
  // Bumped for every socket: events of an older socket are ignored.
  let generation = 0;
  let authenticated = false;
  let authSent = false;
  let attempts = 0;
  let nextId = 1;
  let cancelReconnect: (() => void) | undefined;
  let cancelHandshake: (() => void) | undefined;
  let cancelPing: (() => void) | undefined;
  const pending = new Map<number, Pending>();
  const cache = new Map<string, HaEntityView>();
  const listeners = new Set<(change: HaStateChange) => void>();

  function fail(code: HomeAssistantError["code"]): void {
    options.onFailure?.(code);
  }

  function rejectAll(code: HomeAssistantError["code"]): void {
    const held = [...pending.values()];
    pending.clear();
    for (const entry of held) {
      entry.cancelTimer();
      entry.reject(new HomeAssistantError(code));
    }
  }

  function clearTimers(): void {
    cancelHandshake?.();
    cancelPing?.();
    cancelHandshake = undefined;
    cancelPing = undefined;
  }

  function send(message: Record<string, unknown>): void {
    const text = JSON.stringify(message);
    if (socket === undefined) throw new HomeAssistantError("unavailable");
    socket.send(text);
  }

  function request(
    type: string,
    body: Record<string, unknown>,
    responseType: "result" | "pong" = "result",
  ): Promise<unknown> {
    if (!authenticated || socket === undefined) {
      return Promise.reject(new HomeAssistantError("unavailable"));
    }
    if (pending.size >= maxPending) return Promise.reject(new HomeAssistantError("server_busy"));
    const id = nextId;
    nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const cancelTimer = scheduler.after(requestTimeoutMs, () => {
        pending.delete(id);
        reject(new HomeAssistantError("timeout"));
        // A request that never answers means a dead socket: drop it so it reconnects.
        if (responseType === "pong") dropSocket(generation, CLOSE_NORMAL);
      });
      pending.set(id, { expects: responseType, resolve, reject, cancelTimer });
      try {
        send({ id, type, ...body });
      } catch {
        pending.delete(id);
        cancelTimer();
        reject(new HomeAssistantError("unavailable"));
      }
    });
  }

  function scheduleReconnect(): void {
    state = "reconnecting";
    const delay = Math.min(backoffBaseMs * 2 ** Math.min(attempts, 20), backoffMaxMs);
    attempts += 1;
    cancelReconnect = scheduler.after(delay, () => {
      cancelReconnect = undefined;
      if (state === "reconnecting") open();
    });
  }

  /** The one place a socket ends: from a close event, a failure or an explicit drop. */
  function dropSocket(forGeneration: number, code: number): void {
    if (forGeneration !== generation || socket === undefined) return;
    const closing = socket;
    socket = undefined;
    authenticated = false;
    clearTimers();
    rejectAll("unavailable");
    closeSocket(closing, code);
    if (state === "stopped" || state === "auth_failed") return;
    fail("unavailable");
    scheduleReconnect();
  }

  function applyChange(raw: unknown): void {
    const frame = eventSchema.safeParse(raw);
    if (!frame.success || frame.data.event.event_type !== "state_changed") return;
    const { entity_id: entityId } = frame.data.event.data;
    // Dropped before anything else is read: a non-listed entity never reaches the cache, a
    // listener or the dispatcher.
    if (!options.acceptEntity(entityId)) return;
    const data: Record<string, unknown> = frame.data.event.data;
    const next = stateObjectSchema.safeParse(data["new_state"]);
    const previous = stateObjectSchema.safeParse(data["old_state"]);
    const view = next.success ? shapeState({ ...next.data, entity_id: entityId }) : undefined;
    if (view === undefined) {
      cache.delete(entityId);
      return;
    }
    cache.set(entityId, view);
    const change: HaStateChange = {
      entityId,
      oldState: previous.success ? cleanText(previous.data.state, MAX_STATE_CHARS) : null,
      newState: view.state,
      lastUpdated: next.success ? (next.data.last_updated ?? "") : "",
      contextId: next.success ? (next.data.context?.id ?? "") : "",
      occurredAt: now().toISOString(),
    };
    for (const listener of listeners) {
      try {
        listener(change);
      } catch {
        // A listener must not break the socket loop.
      }
    }
  }

  function loadStates(raw: unknown): void {
    if (!Array.isArray(raw)) throw new HomeAssistantError("bad_response");
    for (const item of raw as unknown[]) {
      const id: unknown =
        typeof item === "object" && item !== null ? Reflect.get(item, "entity_id") : undefined;
      if (typeof id !== "string" || !options.acceptEntity(id)) continue;
      // A newer event already filled this entity: do not overwrite it with the older snapshot.
      if (cache.has(id)) continue;
      const view = shapeState(item);
      if (view !== undefined) cache.set(id, view);
    }
  }

  async function bootstrap(forGeneration: number): Promise<void> {
    try {
      await request("subscribe_events", { event_type: "state_changed" });
      loadStates(await request("get_states", {}));
    } catch {
      dropSocket(forGeneration, CLOSE_NORMAL);
      return;
    }
    if (forGeneration !== generation) return;
    state = "connected";
    attempts = 0;
    schedulePing(forGeneration);
  }

  function schedulePing(forGeneration: number): void {
    cancelPing = scheduler.after(pingIntervalMs, () => {
      if (forGeneration !== generation || !authenticated) return;
      request("ping", {}, "pong").then(
        () => {
          schedulePing(forGeneration);
        },
        () => undefined,
      );
    });
  }

  function onFrame(forGeneration: number, data: unknown): void {
    if (forGeneration !== generation) return;
    if (typeof data !== "string" || data.length > MAX_MESSAGE_CHARS) {
      fail("bad_response");
      dropSocket(forGeneration, typeof data === "string" ? CLOSE_TOO_BIG : CLOSE_PROTOCOL);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      fail("bad_response");
      dropSocket(forGeneration, CLOSE_PROTOCOL);
      return;
    }
    const frame = frameSchema.safeParse(raw);
    if (!frame.success) return;
    switch (frame.data.type) {
      case "auth_required":
        if (authSent || authenticated) return;
        authSent = true;
        try {
          send({ type: "auth", access_token: options.token });
        } catch {
          dropSocket(forGeneration, CLOSE_NORMAL);
        }
        return;
      case "auth_ok":
        // Only once, and only after we sent the token.
        if (!authSent || authenticated) return;
        authenticated = true;
        cancelHandshake?.();
        cancelHandshake = undefined;
        void bootstrap(forGeneration);
        return;
      case "auth_invalid":
        if (!authSent || authenticated) return;
        state = "auth_failed";
        fail("auth_failed");
        dropSocket(forGeneration, CLOSE_NORMAL);
        return;
      case "event":
        if (!authenticated) return;
        applyChange(raw);
        return;
      case "result":
      case "pong":
        if (!authenticated) return;
        settle(raw, frame.data);
        return;
      default:
        // Unknown frames are ignored: Home Assistant may add types.
        return;
    }
  }

  function settle(
    raw: unknown,
    frame: { readonly id?: number | undefined; readonly type: string },
  ): void {
    if (frame.id === undefined) return;
    const entry = pending.get(frame.id);
    if (entry === undefined) return;
    // A pong cannot settle a call_service and a result cannot settle a ping.
    if (frame.type !== entry.expects) return;
    pending.delete(frame.id);
    entry.cancelTimer();
    if (frame.type === "pong") {
      entry.resolve(undefined);
      return;
    }
    const result = resultSchema.safeParse(raw);
    if (!result.success) {
      entry.reject(new HomeAssistantError("bad_response"));
      return;
    }
    if (!result.data.success) {
      entry.reject(new HomeAssistantError(codeOfFailure(result.data.error)));
      return;
    }
    entry.resolve(result.data.result);
  }

  function open(): void {
    generation += 1;
    const mine = generation;
    authenticated = false;
    authSent = false;
    // A new connection starts from a fresh snapshot: nothing seen before the drop is served as
    // current, and an entity removed during the outage disappears. Bootstrap emits no events.
    cache.clear();
    let created: SocketLike;
    try {
      created = options.createSocket(options.url);
    } catch {
      fail("unavailable");
      scheduleReconnect();
      return;
    }
    socket = created;
    if (state !== "reconnecting") state = "connecting";
    cancelHandshake = scheduler.after(handshakeTimeoutMs, () => {
      if (mine === generation && !authenticated) {
        fail("timeout");
        dropSocket(mine, CLOSE_NORMAL);
      }
    });
    created.onMessage((data) => {
      onFrame(mine, data);
    });
    created.onClose(() => {
      // The socket is already gone: only the bookkeeping is left.
      if (mine !== generation) return;
      const wasDropped = socket === undefined;
      if (wasDropped) return;
      socket = undefined;
      authenticated = false;
      clearTimers();
      rejectAll("unavailable");
      if (state === "stopped" || state === "auth_failed") return;
      fail("unavailable");
      scheduleReconnect();
    });
    created.onError(() => {
      // The close event follows an error. Nothing is read from it: it can name the host.
    });
    created.onOpen(() => undefined);
  }

  return {
    start() {
      if (state !== "stopped" && state !== "auth_failed") return;
      attempts = 0;
      state = "connecting";
      open();
    },
    stop() {
      state = "stopped";
      cancelReconnect?.();
      cancelReconnect = undefined;
      clearTimers();
      generation += 1;
      authenticated = false;
      rejectAll("unavailable");
      cache.clear();
      const closing = socket;
      socket = undefined;
      if (closing !== undefined) closeSocket(closing, CLOSE_NORMAL);
    },
    status: () => ({ state, failedAttempts: attempts, inFlight: pending.size }),
    getState: (entityId) => (state === "connected" ? cache.get(entityId) : undefined),
    callService: async ({ domain, service, entityId, data }) => {
      await request("call_service", {
        domain,
        service,
        service_data: data,
        target: { entity_id: entityId },
      });
    },
    onStateChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    openSockets: () => (socket === undefined ? 0 : 1),
  };
}
