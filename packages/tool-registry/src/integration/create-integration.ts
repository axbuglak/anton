import { createInMemorySyncCursorStore, scopeSyncCursors } from "@anton/domain";
import type { ScopedSyncCursors } from "@anton/domain";
import { IntegrationConfigError, safeIssuePaths } from "./config-error.js";
import { IntegrationError, integrationErrorCodeOf } from "./integration-error.js";
import { INTEGRATION_CIRCUIT_STATES, INTEGRATION_HEALTH_STATUSES } from "./integration.js";
import type {
  Integration,
  IntegrationErrorCode,
  IntegrationEvent,
  IntegrationHealthBody,
  IntegrationHealthReport,
  IntegrationLifecycleState,
  IntegrationSpec,
} from "./integration.js";

const STATE_WORD = /^[a-z][a-z0-9_]{0,39}$/;
const ID_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const MAX_COUNTER = 1_000_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;

class OperationTimeout extends Error {}

/** Settles with the operation, or rejects with `OperationTimeout` after `ms`. The timer is always cleared. */
async function withTimeout<T>(operation: () => T | Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new OperationTimeout());
    }, ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
const OK_BODY: IntegrationHealthBody = { status: "ok", errorCode: null, detail: null };

function counter(value: number | null): number | null {
  if (value === null) return null;
  return Number.isInteger(value) && value >= 0 && value <= MAX_COUNTER ? value : null;
}

/** Whatever a behavior reports is re-checked here, so a bug there cannot put text on the wire. */
function sanitize(body: IntegrationHealthBody): IntegrationHealthBody {
  const detail = body.detail;
  const circuit =
    detail?.circuit != null && INTEGRATION_CIRCUIT_STATES.includes(detail.circuit)
      ? detail.circuit
      : null;
  const cleanDetail =
    detail === null || !STATE_WORD.test(detail.state)
      ? null
      : {
          state: detail.state,
          circuit,
          inFlightCalls: counter(detail.inFlightCalls),
          failedAttempts: counter(detail.failedAttempts),
        };
  if (!INTEGRATION_HEALTH_STATUSES.includes(body.status)) {
    return { status: "error", errorCode: "internal_error", detail: cleanDetail };
  }
  if (body.status === "ok") return { status: "ok", errorCode: null, detail: cleanDetail };
  // A degraded source may have no code yet (still connecting); an error always names one.
  const code =
    body.errorCode === null && body.status === "degraded"
      ? null
      : integrationErrorCodeOf({ code: body.errorCode }, "internal_error");
  return { status: body.status, errorCode: code, detail: cleanDetail };
}

/**
 * Wraps one behavior in the shared lifecycle (ADR-0056): serialized start and stop, idempotent,
 * never rejecting, failures as closed codes, event subscriptions bound to the running state, and
 * a health report that is re-validated. A function, not a base class: this is the only lifecycle
 * code and an integration has nothing to override but its behavior (no Template Method needed).
 * Throws `IntegrationConfigError` for a bad config, naming fields only.
 */
export function createIntegration<C>(spec: IntegrationSpec<C>): Integration {
  if (!ID_PATTERN.test(spec.id)) throw new IntegrationConfigError("invalid", ["id"]);
  const parsed = spec.configSchema.safeParse(spec.config);
  if (!parsed.success) {
    throw new IntegrationConfigError(spec.id, safeIssuePaths(parsed.error.issues));
  }
  const cursors: ScopedSyncCursors =
    spec.cursors ??
    scopeSyncCursors(createInMemorySyncCursorStore(), spec.id, () => spec.clock.now());
  const behavior = spec.build(parsed.data, { clock: spec.clock, cursors });
  const subscriptions = behavior.subscriptions ?? [];

  let state: IntegrationLifecycleState = "stopped";
  let failure: IntegrationErrorCode | undefined;
  let probeFailure: IntegrationErrorCode | undefined;
  let unsubscribers: (() => void)[] = [];
  const timeoutMs = spec.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;

  function codeFor(
    error: unknown,
    fallback: IntegrationErrorCode,
    timeoutCode: IntegrationErrorCode,
    operation: string,
  ): IntegrationErrorCode {
    const code =
      error instanceof OperationTimeout ? timeoutCode : integrationErrorCodeOf(error, fallback);
    // The class and the closed code only: the message may quote a token, a URL or a path.
    spec.logger?.warn(
      {
        integrationId: spec.id,
        operation,
        errorClass: error instanceof Error ? error.constructor.name : typeof error,
        code,
      },
      "integration operation failed",
    );
    return code;
  }
  // Operations run one after another: a stop issued during a start waits for it, never races it.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (operation: () => Promise<void>): Promise<void> => {
    const run = queue.then(operation);
    queue = run.catch(() => undefined);
    return run;
  };

  function unsubscribe(): void {
    const held = unsubscribers;
    unsubscribers = [];
    for (const release of held) {
      try {
        release();
      } catch (error) {
        // A throwing unsubscribe must not keep the others subscribed.
        codeFor(error, "internal_error", "internal_error", "unsubscribe");
      }
    }
  }

  async function release(): Promise<IntegrationErrorCode | undefined> {
    unsubscribe();
    try {
      await withTimeout(() => behavior.stop?.(), timeoutMs);
      return undefined;
    } catch (error) {
      return codeFor(error, "stop_failed", "stop_timeout", "stop");
    }
  }

  async function doStart(): Promise<void> {
    if (state === "running") return;
    try {
      await withTimeout(() => behavior.start?.(), timeoutMs);
      const bus = spec.events;
      if (bus !== undefined) {
        unsubscribers = subscriptions.map((subscription) =>
          bus.subscribe(subscription.type, (event: IntegrationEvent, context: unknown) =>
            subscription.handle(event, context),
          ),
        );
      }
      state = "running";
      failure = undefined;
    } catch (error) {
      // Whatever was opened before the throw is released again: a failed start leaks nothing.
      failure = codeFor(error, "start_failed", "start_timeout", "start");
      await release();
      state = "stopped";
    }
  }

  async function doStop(): Promise<void> {
    if (state === "stopped" && unsubscribers.length === 0 && failure === undefined) return;
    const stopFailure = await release();
    state = "stopped";
    probeFailure = undefined;
    failure = stopFailure;
  }

  function reported(): IntegrationHealthBody {
    if (behavior.health === undefined) return OK_BODY;
    try {
      return sanitize(behavior.health());
    } catch {
      return { status: "error", errorCode: "internal_error", detail: null };
    }
  }

  function body(): IntegrationHealthBody {
    if (failure !== undefined) return { status: "error", errorCode: failure, detail: null };
    const current = reported();
    // The last probe failed while the behavior still says ok: the source is reachable in memory
    // but not in fact, so it is degraded until a probe succeeds again.
    if (state === "running" && probeFailure !== undefined && current.status === "ok") {
      return { status: "degraded", errorCode: probeFailure, detail: current.detail };
    }
    return current;
  }

  function health(): IntegrationHealthReport {
    return { ...body(), checkedAt: spec.clock.now().toISOString() };
  }

  return {
    id: spec.id,
    displayName: spec.displayName,
    permissions: [...behavior.permissions].sort(),
    tools: behavior.tools,
    subscriptions,
    cursors: behavior.cursors ?? [],
    get state() {
      return state;
    },
    start: () => enqueue(doStart),
    stop: () => enqueue(doStop),
    health,
    healthCheck: async () => {
      if (behavior.probe === undefined || state !== "running") return health();
      await enqueue(async () => {
        try {
          await withTimeout(() => behavior.probe?.(), timeoutMs);
          probeFailure = undefined;
        } catch (error) {
          probeFailure = codeFor(error, "unavailable", "probe_timeout", "probe");
        }
      });
      return health();
    },
  };
}

export { IntegrationError };
