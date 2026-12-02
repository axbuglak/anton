import { ApiError, NetworkError, UnexpectedResponseError } from "@anton/api-client";

export const CONNECTED_INTERVAL_MS = 5_000;
export const RETRY_INTERVAL_MS = 2_000;
export const PROBE_TIMEOUT_MS = 3_000;
export const FAILURE_THRESHOLD = 2;

const HTTP_FORBIDDEN = 403;
const HTTP_SERVER_ERROR = 500;

export type ConnectionState = "connecting" | "connected" | "disconnected";
export type DisconnectReason = "unreachable" | "forbidden" | "error";

export interface ConnectionStatus {
  readonly state: ConnectionState;
  readonly reason?: DisconnectReason;
}

export const CONNECTING_STATUS: ConnectionStatus = { state: "connecting" };
const CONNECTED_STATUS: ConnectionStatus = { state: "connected" };

export interface ConnectionMonitorOptions {
  /** Resolves when the backend is healthy. Must honour the signal. Keep its identity stable. */
  readonly probe: (signal: AbortSignal) => Promise<void>;
  /** Delay between probes while healthy. */
  readonly intervalMs?: number | undefined;
  /** Delay between probes while connecting, after a failure, or disconnected. */
  readonly retryIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  /** Consecutive failures before the state becomes `disconnected`. */
  readonly failureThreshold?: number | undefined;
}

class ProbeTimeoutError extends Error {
  constructor() {
    super("The connection probe timed out");
    this.name = "ProbeTimeoutError";
  }
}

type ProbeOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

function classifyUnexpectedResponse(error: UnexpectedResponseError): DisconnectReason {
  switch (error.kind) {
    // A proxy answering 5xx without the API envelope means the backend is not behind it.
    case "no_error_envelope":
      return "unreachable";
    // The backend answered, but not with what the contract allows: a fault, not an outage.
    case "invalid_body":
      return "error";
  }
}

function classifyProbeFailure(error: unknown): DisconnectReason {
  if (error instanceof ApiError) {
    if (error.status === HTTP_FORBIDDEN) return "forbidden";
    return error.status >= HTTP_SERVER_ERROR ? "unreachable" : "error";
  }
  if (error instanceof UnexpectedResponseError) return classifyUnexpectedResponse(error);
  if (error instanceof NetworkError || error instanceof ProbeTimeoutError) return "unreachable";
  return "error";
}

// A probe that ignores its signal must not stall the loop, so the deadline is enforced here.
// Only the deadline reaches an outcome: stopping the monitor discards the outcome.
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(new ProbeTimeoutError());
      },
      { once: true },
    );
  });
}

async function attemptProbe(
  probe: ConnectionMonitorOptions["probe"],
  signal: AbortSignal,
): Promise<ProbeOutcome> {
  try {
    await Promise.race([probe(signal), rejectOnAbort(signal)]);
    return { ok: true };
  } catch (error) {
    // A probe aborted by the deadline may reject with its own abort error. It is still a timeout.
    return { ok: false, error: signal.aborted ? new ProbeTimeoutError() : error };
  }
}

/**
 * Polls the backend with chained timeouts, so two probes never overlap, and probes at once when
 * the page becomes visible or the browser comes back online. Returns a stop function.
 */
export function startConnectionMonitor(
  options: ConnectionMonitorOptions,
  onChange: (status: ConnectionStatus) => void,
): () => void {
  const {
    probe,
    intervalMs = CONNECTED_INTERVAL_MS,
    retryIntervalMs = RETRY_INTERVAL_MS,
    timeoutMs = PROBE_TIMEOUT_MS,
    failureThreshold = FAILURE_THRESHOLD,
  } = options;

  let status = CONNECTING_STATUS;
  let consecutiveFailures = 0;
  let stopped = false;
  // A function, so TypeScript does not narrow the flag across the await in runProbe.
  const isStopped = (): boolean => stopped;
  let nextProbeTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;

  const publish = (next: ConnectionStatus): void => {
    if (next.state === status.state && next.reason === status.reason) return;
    status = next;
    onChange(next);
  };

  const recordOutcome = (outcome: ProbeOutcome): void => {
    if (outcome.ok) {
      consecutiveFailures = 0;
      publish(CONNECTED_STATUS);
      return;
    }
    consecutiveFailures += 1;
    if (consecutiveFailures >= failureThreshold) {
      publish({ state: "disconnected", reason: classifyProbeFailure(outcome.error) });
    }
  };

  const scheduleNextProbe = (): void => {
    const healthy = status.state === "connected" && consecutiveFailures === 0;
    nextProbeTimer = setTimeout(() => void runProbe(), healthy ? intervalMs : retryIntervalMs);
  };

  const runProbe = async (): Promise<void> => {
    if (isStopped() || inFlight !== undefined) return;
    clearTimeout(nextProbeTimer);
    const controller = new AbortController();
    inFlight = controller;
    deadlineTimer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    const outcome = await attemptProbe(probe, controller.signal);

    clearTimeout(deadlineTimer);
    if (isStopped()) return;
    inFlight = undefined;
    recordOutcome(outcome);
    scheduleNextProbe();
  };

  const probeNow = (): void => {
    void runProbe();
  };
  const onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") probeNow();
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("online", probeNow);
  probeNow();

  return () => {
    stopped = true;
    clearTimeout(nextProbeTimer);
    clearTimeout(deadlineTimer);
    inFlight?.abort();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("online", probeNow);
  };
}
