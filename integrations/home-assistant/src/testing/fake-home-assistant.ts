import type { Scheduler, SocketLike } from "../socket.js";

// A mocked Home Assistant for tests: an in-process fake WebSocket and a manual scheduler. No
// network, no real timers, no real token. The server side speaks the frames the client expects.

export interface FakeStateInput {
  readonly entityId: string;
  readonly state: string;
  readonly attributes?: Record<string, unknown>;
  readonly lastUpdated?: string;
  readonly contextId?: string;
}

function stateObject(input: FakeStateInput): Record<string, unknown> {
  return {
    entity_id: input.entityId,
    state: input.state,
    attributes: input.attributes ?? {},
    last_updated: input.lastUpdated ?? "2026-12-11T10:00:00.000000+00:00",
    context: { id: input.contextId ?? "ctx-1" },
  };
}

export class FakeSocket implements SocketLike {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  closeCode: number | undefined;
  private openListener: (() => void) | undefined;
  private messageListener: ((data: unknown) => void) | undefined;
  private closeListener: (() => void) | undefined;
  constructor(
    readonly url: string,
    private readonly server: FakeHomeAssistant,
  ) {}
  send(data: string): void {
    if (this.closed) throw new Error("socket is closed");
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    this.server.receive(this, message);
  }
  close(code?: number): void {
    // Exactly like Node's WebSocket: any other code throws and the socket stays open.
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
      throw new Error("InvalidAccessError");
    }
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.server.disconnected(this);
    this.closeListener?.();
  }
  onOpen(listener: () => void): void {
    this.openListener = listener;
  }
  onMessage(listener: (data: unknown) => void): void {
    this.messageListener = listener;
  }
  onClose(listener: () => void): void {
    this.closeListener = listener;
  }
  onError(): void {
    // Errors are not modelled: a close is what the client acts on.
  }
  /** Server to client. */
  push(frame: unknown): void {
    this.messageListener?.(typeof frame === "string" ? frame : JSON.stringify(frame));
  }
  pushRaw(data: unknown): void {
    this.messageListener?.(data);
  }
  /** The server side hangs up. */
  serverClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.server.disconnected(this);
    this.closeListener?.();
  }
  fireOpen(): void {
    this.openListener?.();
  }
}

export interface FakeHomeAssistantOptions {
  readonly token: string;
  readonly states?: readonly FakeStateInput[];
}

/** The fake server. Counts sockets, checks the token and answers the few commands used. */
export class FakeHomeAssistant {
  readonly sockets: FakeSocket[] = [];
  readonly created: string[] = [];
  /** Every `call_service` frame received, as the client sent it. */
  readonly serviceCalls: Record<string, unknown>[] = [];
  /** Tokens seen in `auth` frames. */
  readonly tokensSeen: string[] = [];
  states: FakeStateInput[];
  failAuth = false;
  /** Do not answer these command types (to test a timeout). */
  readonly silentTypes = new Set<string>();
  /** Answer `call_service` with success false. */
  failServiceCalls = false;
  /** Refuse new connections (the socket closes at once). */
  refuse = false;
  private readonly subscribed = new Set<FakeSocket>();

  constructor(private readonly options: FakeHomeAssistantOptions) {
    this.states = [...(options.states ?? [])];
  }

  /** The factory the client receives. */
  readonly createSocket = (url: string): SocketLike => {
    this.created.push(url);
    const socket = new FakeSocket(url, this);
    this.sockets.push(socket);
    queueMicrotask(() => {
      if (this.refuse) {
        socket.serverClose();
        return;
      }
      socket.fireOpen();
      socket.push({ type: "auth_required", ha_version: "2026.1.0" });
    });
    return socket;
  };

  get open(): number {
    return this.sockets.filter((socket) => !socket.closed).length;
  }

  get last(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error("no socket yet");
    return socket;
  }

  disconnected(socket: FakeSocket): void {
    this.subscribed.delete(socket);
  }

  receive(socket: FakeSocket, message: Record<string, unknown>): void {
    const type = String(message["type"]);
    if (type === "auth") {
      if (this.silentTypes.has("auth")) return;
      this.tokensSeen.push(String(message["access_token"]));
      const good = message["access_token"] === this.options.token && !this.failAuth;
      queueMicrotask(() => {
        socket.push({ type: good ? "auth_ok" : "auth_invalid", message: "Invalid access token" });
      });
      return;
    }
    if (this.silentTypes.has(type)) return;
    const id = message["id"];
    if (type === "subscribe_events") this.subscribed.add(socket);
    if (type === "call_service") {
      this.serviceCalls.push(message);
      queueMicrotask(() => {
        socket.push({ id, type: "result", success: !this.failServiceCalls, result: {} });
      });
      return;
    }
    queueMicrotask(() => {
      if (type === "ping") socket.push({ id, type: "pong" });
      else if (type === "get_states") {
        socket.push({
          id,
          type: "result",
          success: true,
          result: this.states.map((state) => stateObject(state)),
        });
      } else socket.push({ id, type: "result", success: true, result: null });
    });
  }

  /** Home Assistant announces a state change to every subscribed socket. */
  changeState(next: FakeStateInput, previous?: string): void {
    for (const socket of this.subscribed) {
      socket.push({
        id: 1,
        type: "event",
        event: {
          event_type: "state_changed",
          data: {
            entity_id: next.entityId,
            old_state: previous === undefined ? null : stateObject({ ...next, state: previous }),
            new_state: stateObject(next),
          },
        },
      });
    }
  }
}

/** Lets the microtasks the fake queued run: a fixed number of turns, never a timer. */
export async function flush(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

/** A scheduler on a manual clock: nothing fires until `advance`. */
export interface ManualScheduler extends Scheduler {
  advance(ms: number): void;
  pending(): number;
}

export function createManualScheduler(): ManualScheduler {
  let now = 0;
  let next = 0;
  const tasks = new Map<number, { at: number; task: () => void }>();
  return {
    after(ms, task) {
      next += 1;
      const id = next;
      tasks.set(id, { at: now + ms, task });
      return () => {
        tasks.delete(id);
      };
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...tasks.entries()]
          .filter(([, entry]) => entry.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        tasks.delete(due[0]);
        now = due[1].at;
        due[1].task();
      }
      now = target;
    },
    pending: () => tasks.size,
  };
}

export const TEST_TOKEN = "ha-test-token-0123456789abcdef";
export const TEST_URL = "https://ha.example.test:8123";
