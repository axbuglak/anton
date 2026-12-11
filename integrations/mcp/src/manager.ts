import type { McpServerConfig } from "./config.js";
import type {
  McpCallResult,
  McpConnection,
  McpConnectionFactory,
  McpToolDescriptor,
} from "./connection.js";
import { createCircuitBreaker } from "./circuit-breaker.js";
import type { CircuitBreaker, CircuitState } from "./circuit-breaker.js";
import { McpError } from "./mcp-error.js";
import type { McpErrorCode } from "./mcp-error.js";

export type McpServerState = "disabled" | "connecting" | "connected" | "reconnecting" | "stopped";

export interface McpServerHealth {
  readonly id: string;
  readonly state: McpServerState;
  readonly toolCount: number;
  readonly lastErrorCode: McpErrorCode | undefined;
  readonly failedAttempts: number;
  readonly circuit: CircuitState;
  readonly inFlightCalls: number;
}

/** Ids and codes only: never arguments, output, env values or server messages. */
export interface McpLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface McpManagerOptions {
  readonly servers: readonly McpServerConfig[];
  readonly createConnection: McpConnectionFactory;
  readonly logger?: McpLogger;
  readonly reconnectInitialMs?: number;
  readonly reconnectMaxMs?: number;
  /** A connection must stay up this long before its failure count resets (anti-flapping). */
  readonly stabilityWindowMs?: number;
  /** Injectable for tests. */
  readonly now?: () => number;
  /**
   * Servers the user switched off earlier (P6-04, ADR-0047): they start as disabled and are never
   * connected, so no process is spawned for them. Only a config-enabled server can be re-enabled.
   */
  readonly disabledServerIds?: ReadonlySet<string>;
}

export interface McpClientManager {
  /** Connects every enabled server in parallel. Never throws: a failure becomes health. */
  start(): Promise<void>;
  health(): readonly McpServerHealth[];
  /** Tools from the last successful discovery of a connected server. */
  tools(serverId: string): readonly McpToolDescriptor[];
  /**
   * Called with the server id whenever what `tools(serverId)` returns may have changed: after a
   * (re)connect and after a loss, a call timeout or stop. A throwing listener is logged and never
   * disturbs the manager.
   */
  onToolsChanged(listener: (serverId: string) => void): () => void;
  callTool(
    serverId: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<McpCallResult>;
  /**
   * Turns a server off: the connection closes, no reconnect is tried and `tools()` is empty at
   * once. `enableServer` (the user's own choice, P6-04) can turn it back on.
   */
  disableServer(serverId: string): Promise<void>;
  /**
   * Undoes `disableServer` for a server the CONFIG enables, and starts connecting (not awaited:
   * the result shows in `health()`). Throws `McpError("server_config_disabled")` for a server the
   * config file left off: the file is the user's deliberate trust decision, the API cannot
   * override it. No effect after `stop()`.
   */
  enableServer(serverId: string): void;
  stop(): Promise<void>;
}

const DEFAULT_RECONNECT_INITIAL_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const BACKOFF_FACTOR = 2;
const DEFAULT_STABILITY_WINDOW_MS = 30_000;
// The adapter has its own timeouts; this guard covers an adapter that hangs without honoring them.
const GUARD_MARGIN_MS = 1_000;

interface Entry {
  readonly config: McpServerConfig;
  state: McpServerState;
  connection: McpConnection | undefined;
  tools: readonly McpToolDescriptor[];
  lastErrorCode: McpErrorCode | undefined;
  failedAttempts: number;
  retryTimer: NodeJS.Timeout | undefined;
  connectedAt: number | undefined;
  disabledAtRuntime: boolean;
  // Per server, never shared (ADR-0046): one wedged server cannot slow or open another.
  readonly breaker: CircuitBreaker;
  inFlight: number;
}

function withGuard<T>(work: Promise<T>, ms: number, code: McpErrorCode): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new McpError(code, "MCP operation timed out"));
    }, ms);
  });
  return Promise.race([work, guard]).finally(() => {
    clearTimeout(timer);
  });
}

function codeOf(error: unknown): McpErrorCode {
  return error instanceof McpError ? error.code : "protocol_error";
}

export function createMcpClientManager(options: McpManagerOptions): McpClientManager {
  const initialMs = options.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS;
  const maxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  const stabilityMs = options.stabilityWindowMs ?? DEFAULT_STABILITY_WINDOW_MS;
  // Monotonic by default: a wall-clock step (NTP, sleep) must not hold a circuit open or fake stability.
  const now = options.now ?? ((): number => performance.now());
  const entries = new Map<string, Entry>();
  let stopped = false;
  const changeListeners: ((serverId: string) => void)[] = [];
  // A function so lint does not narrow the flag across awaits: stop() can run during them.
  const isStopped = (): boolean => stopped;

  for (const config of options.servers) {
    const switchedOff = config.enabled && options.disabledServerIds?.has(config.id) === true;
    entries.set(config.id, {
      config,
      state: config.enabled && !switchedOff ? "stopped" : "disabled",
      connection: undefined,
      tools: [],
      lastErrorCode: undefined,
      failedAttempts: 0,
      retryTimer: undefined,
      connectedAt: undefined,
      disabledAtRuntime: switchedOff,
      breaker: createCircuitBreaker({
        failureThreshold: config.breakerFailureThreshold,
        openMs: config.breakerOpenMs,
        now,
      }),
      inFlight: 0,
    });
  }

  function notifyChanged(entry: Entry): void {
    for (const listener of changeListeners) {
      try {
        listener(entry.config.id);
      } catch {
        // Never the error itself: a listener may quote tool data.
        options.logger?.warn({ serverId: entry.config.id }, "mcp change listener failed");
      }
    }
  }

  function entryOf(serverId: string): Entry {
    const entry = entries.get(serverId);
    if (entry === undefined) throw new McpError("server_unknown", "Unknown MCP server");
    return entry;
  }

  async function discard(entry: Entry): Promise<void> {
    const connection = entry.connection;
    const hadTools = entry.tools.length > 0;
    entry.connection = undefined;
    entry.tools = [];
    // close() failing must not stop shutdown or a reconnect.
    await connection?.close().catch(() => undefined);
    // After the tools are gone: a listener must never see a stale tool list. Nothing to tell when
    // no tool was ever offered (a failed connect attempt).
    if (hadTools) notifyChanged(entry);
  }

  function scheduleRetry(entry: Entry): void {
    if (stopped || entry.disabledAtRuntime) return;
    entry.state = "reconnecting";
    const delay = Math.min(
      initialMs * BACKOFF_FACTOR ** Math.max(entry.failedAttempts - 1, 0),
      maxMs,
    );
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = undefined;
      void attempt(entry);
    }, delay);
    entry.retryTimer.unref();
  }

  // A connection that dies inside the stability window keeps its failure count, so a flapping
  // server backs off instead of reconnecting at the minimum delay forever.
  function noteFailure(entry: Entry): void {
    const stable = entry.connectedAt !== undefined && now() - entry.connectedAt >= stabilityMs;
    entry.failedAttempts = stable ? 1 : entry.failedAttempts + 1;
    entry.connectedAt = undefined;
  }

  function onConnectionLost(entry: Entry, lost: McpConnection): void {
    if (stopped || entry.connection !== lost) return;
    entry.lastErrorCode = "connection_closed";
    noteFailure(entry);
    options.logger?.warn({ serverId: entry.config.id }, "mcp server connection lost");
    void discard(entry).then(() => {
      scheduleRetry(entry);
    });
  }

  async function attempt(entry: Entry): Promise<void> {
    if (stopped || entry.disabledAtRuntime) return;
    entry.state = entry.failedAttempts > 0 ? "reconnecting" : "connecting";
    const connection = options.createConnection(entry.config);
    entry.connection = connection;
    try {
      connection.onClose(() => {
        onConnectionLost(entry, connection);
      });
      const guardMs = entry.config.connectTimeoutMs + GUARD_MARGIN_MS;
      await withGuard(connection.connect(), guardMs, "connect_timeout");
      const tools = await withGuard(
        connection.listTools(),
        entry.config.callTimeoutMs + GUARD_MARGIN_MS,
        "call_timeout",
      );
      if (isStopped() || entry.connection !== connection) {
        await connection.close().catch(() => undefined);
        return;
      }
      entry.tools = tools;
      entry.state = "connected";
      entry.lastErrorCode = undefined;
      entry.connectedAt = now();
      notifyChanged(entry);
      options.logger?.info(
        { serverId: entry.config.id, toolCount: tools.length },
        "mcp server connected",
      );
    } catch (error) {
      if (entry.connection === connection) {
        entry.lastErrorCode = codeOf(error);
        noteFailure(entry);
        options.logger?.warn(
          { serverId: entry.config.id, code: entry.lastErrorCode },
          "mcp server connect failed",
        );
        await discard(entry);
        scheduleRetry(entry);
      }
    }
  }

  return {
    async start() {
      stopped = false;
      await Promise.all(
        [...entries.values()]
          .filter((entry) => entry.config.enabled && !entry.disabledAtRuntime)
          .map((entry) => attempt(entry)),
      );
    },

    health() {
      return [...entries.values()].map((entry) => ({
        id: entry.config.id,
        state: entry.state,
        toolCount: entry.tools.length,
        lastErrorCode: entry.lastErrorCode,
        failedAttempts: entry.failedAttempts,
        circuit: entry.breaker.state(),
        inFlightCalls: entry.inFlight,
      }));
    },

    tools(serverId) {
      const entry = entryOf(serverId);
      return entry.state === "connected" ? entry.tools : [];
    },

    onToolsChanged(listener) {
      changeListeners.push(listener);
      return () => {
        const index = changeListeners.indexOf(listener);
        if (index >= 0) changeListeners.splice(index, 1);
      };
    },

    async callTool(serverId, tool, args) {
      const entry = entryOf(serverId);
      const connection = entry.connection;
      if (entry.state !== "connected" || connection === undefined) {
        throw new McpError("server_not_connected", "MCP server is not connected");
      }
      // Checked before the breaker so a refused call never uses up the half-open probe.
      if (entry.inFlight >= entry.config.maxConcurrentCalls) {
        throw new McpError("server_busy", "MCP server has too many calls in flight");
      }
      const ticket = entry.breaker.tryAcquire();
      if (ticket === undefined) {
        throw new McpError("circuit_open", "MCP server is failing: calls are paused");
      }
      const guardMs = entry.config.callTimeoutMs + GUARD_MARGIN_MS;
      entry.inFlight += 1;
      try {
        const result = await withGuard(connection.callTool(tool, args), guardMs, "call_timeout");
        // A tool-level error (isError) means the server answered: it is not a server failure.
        entry.breaker.recordSuccess(ticket);
        return result;
      } catch (error) {
        entry.breaker.recordFailure(ticket);
        if (entry.breaker.state() === "open") {
          options.logger?.warn(
            { serverId, code: codeOf(error), circuit: "open" },
            "mcp circuit opened",
          );
        }
        // A hang means the server is wedged: drop it and let backoff reconnect.
        if (codeOf(error) === "call_timeout" && entry.connection === connection) {
          entry.lastErrorCode = "call_timeout";
          noteFailure(entry);
          void discard(entry).then(() => {
            scheduleRetry(entry);
          });
        }
        throw error;
      } finally {
        entry.inFlight -= 1;
      }
    },

    async disableServer(serverId) {
      const entry = entryOf(serverId);
      entry.disabledAtRuntime = true;
      if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
      entry.state = "disabled";
      await discard(entry);
    },

    enableServer(serverId) {
      const entry = entryOf(serverId);
      if (!entry.config.enabled) {
        throw new McpError("server_config_disabled", "The config file leaves this server off");
      }
      if (isStopped() || !entry.disabledAtRuntime) return;
      entry.disabledAtRuntime = false;
      entry.state = "stopped";
      entry.failedAttempts = 0;
      entry.lastErrorCode = undefined;
      void attempt(entry);
    },

    async stop() {
      stopped = true;
      await Promise.all(
        [...entries.values()].map(async (entry) => {
          if (entry.retryTimer !== undefined) clearTimeout(entry.retryTimer);
          entry.retryTimer = undefined;
          await discard(entry);
          if (entry.config.enabled && !entry.disabledAtRuntime) entry.state = "stopped";
        }),
      );
      changeListeners.length = 0;
    },
  };
}
