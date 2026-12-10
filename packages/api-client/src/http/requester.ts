import { CLIENT_HEADER_NAME, CLIENT_HEADER_VALUE } from "@anton/shared";
import { abortable } from "../abortable.js";
import { ApiError, NetworkError, UnexpectedResponseError, errorFromResponse } from "../errors.js";
import type { ClearTimer, FetchLike, SetTimer } from "../types.js";
import { InvalidArgumentError } from "./invalid-argument-error.js";
import { readJsonBody } from "./read-json-body.js";

/** The part of a Zod schema the client needs. Keeps this module free of a direct zod import. */
export interface ResponseSchema<Output> {
  safeParse(data: unknown): { readonly success: true; readonly data: Output } | { success: false };
}

export interface RequesterDeps {
  readonly baseUrl: string;
  readonly fetch: FetchLike;
  readonly setTimer: SetTimer;
  readonly clearTimer: ClearTimer;
  readonly requestTimeoutMs: number;
}

export interface RequestSpec<Output> {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  /** Sent as JSON. Omit for requests without a payload. */
  readonly body?: unknown;
  readonly schema: ResponseSchema<Output>;
  readonly signal?: AbortSignal | undefined;
}

/** The spec is built lazily so a bad argument (an invalid id) rejects the promise, never throws synchronously. */
export type Requester = <Output>(buildSpec: () => RequestSpec<Output>) => Promise<Output>;

interface Deadline {
  readonly signal: AbortSignal;
  clear(): void;
}

// The deadline uses the injected timer, not AbortSignal.timeout, so tests control it and
// `clear` always releases it.
function startDeadline(deps: RequesterDeps, callerSignal: AbortSignal | undefined): Deadline {
  const timeout = new AbortController();
  const handle = deps.setTimer(() => {
    timeout.abort();
  }, deps.requestTimeoutMs);
  return {
    signal:
      callerSignal === undefined ? timeout.signal : AbortSignal.any([callerSignal, timeout.signal]),
    clear: () => {
      deps.clearTimer(handle);
    },
  };
}

function toRequestError(error: unknown, callerSignal: AbortSignal | undefined): unknown {
  if (callerSignal?.aborted === true) {
    return callerSignal.reason;
  }
  if (error instanceof ApiError || error instanceof UnexpectedResponseError) {
    return error;
  }
  return new NetworkError({ cause: error });
}

// Outside the request try block: a circular or BigInt payload is the caller's bug, not a network failure.
function serializeBody(body: unknown): string | undefined {
  if (body === undefined) {
    return undefined;
  }
  try {
    return JSON.stringify(body);
  } catch (error) {
    throw new InvalidArgumentError("body", { cause: error });
  }
}

function buildInit(
  spec: RequestSpec<unknown>,
  body: string | undefined,
  signal: AbortSignal,
): RequestInit {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (spec.method !== "GET") {
    // The server accepts an empty JSON body, so bodyless POSTs still declare JSON.
    headers["Content-Type"] = "application/json";
    // A custom header makes a cross-site form or a simple request unable to act as this client:
    // the server requires it on cookie-authenticated writes (ADR-0042). Not a secret.
    headers[CLIENT_HEADER_NAME] = CLIENT_HEADER_VALUE;
  }
  return {
    method: spec.method,
    headers,
    credentials: "same-origin",
    signal,
    ...(body === undefined ? {} : { body }),
  };
}

/** Facade over one JSON request: deadline, error mapping, bounded read and schema validation. */
export function createRequester(deps: RequesterDeps): Requester {
  return async function request<Output>(buildSpec: () => RequestSpec<Output>): Promise<Output> {
    const spec = buildSpec();
    const body = serializeBody(spec.body);
    spec.signal?.throwIfAborted();
    const deadline = startDeadline(deps, spec.signal);
    try {
      // `abortable` keeps the deadline real even when a fetch implementation ignores its signal.
      const response = await abortable(
        () => deps.fetch(deps.baseUrl + spec.path, buildInit(spec, body, deadline.signal)),
        deadline.signal,
      );
      if (!response.ok) {
        const failure = await errorFromResponse(response, deadline.signal);
        // errorFromResponse swallows a read failure, so an abort during it must be re-raised here.
        deadline.signal.throwIfAborted();
        throw failure;
      }
      const parsed = spec.schema.safeParse(await readJsonBody(response, deadline.signal));
      if (!parsed.success) {
        throw new UnexpectedResponseError(response.status, "invalid_body");
      }
      return parsed.data;
    } catch (error) {
      throw toRequestError(error, spec.signal);
    } finally {
      deadline.clear();
    }
  };
}
