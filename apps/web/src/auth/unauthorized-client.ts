import { ApiError, type ApiClient } from "@anton/api-client";

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

function isAsyncIterable(value: unknown): value is AsyncGenerator<unknown, void, void> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

/**
 * Wraps every client call so a 401 from any of them reports once to `onUnauthorized` and is then
 * rethrown unchanged. The UI answers by showing the pairing screen: there is no retry and no
 * refresh loop here (ADR-0042). `getAuthStatus` and `pair` are exempt: a 401 from pairing is a
 * wrong token, not a lost session.
 */
export function withUnauthorizedHandler(client: ApiClient, onUnauthorized: () => void): ApiClient {
  const exempt = new Set<string>(["getAuthStatus", "pair", "getHealth"]);
  const wrapped: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(client)) {
    if (typeof member !== "function" || exempt.has(name)) {
      wrapped[name] = member;
      continue;
    }
    const call = member as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]): unknown => {
      const result = call.apply(client, args);
      if (result instanceof Promise) {
        return result.catch((error: unknown) => {
          if (isUnauthorized(error)) onUnauthorized();
          throw error;
        });
      }
      if (isAsyncIterable(result)) {
        return (async function* () {
          try {
            yield* result;
          } catch (error) {
            if (isUnauthorized(error)) onUnauthorized();
            throw error;
          }
        })();
      }
      return result;
    };
  }
  return wrapped as unknown as ApiClient;
}
