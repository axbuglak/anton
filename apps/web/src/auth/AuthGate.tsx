import { ApiError } from "@anton/api-client";
import type { AuthStatus } from "@anton/shared";
import { ApiProvider } from "../app/ApiProvider.js";
import type { ApiClient } from "@anton/api-client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { PairingScreen } from "./PairingScreen.js";
import { withUnauthorizedHandler } from "./unauthorized-client.js";

type GateState =
  | { readonly kind: "checking" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "locked" }
  | { readonly kind: "open"; readonly status: AuthStatus };

const AuthContext = createContext<AuthStatus | null>(null);

/** The auth status once the gate is open. Null outside a gate (a test): treated as localhost-dev. */
export function useAuthStatus(): AuthStatus | null {
  return useContext(AuthContext);
}

interface Props {
  readonly client: ApiClient;
  readonly children: ReactNode;
}

/**
 * Asks `GET /auth/status` once at startup. `localhost-dev` and a valid session open the app,
 * anything else shows the pairing screen. A 401 from any later call locks the app again, once,
 * with no retry loop. Provides the API client, wrapped so those 401s reach this gate.
 */
export function AuthGate({ client, children }: Props): ReactElement {
  const [state, setState] = useState<GateState>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);

  const lock = useCallback(() => {
    setState((current) => (current.kind === "open" ? { kind: "locked" } : current));
  }, []);
  const guarded = useMemo(() => withUnauthorizedHandler(client, lock), [client, lock]);

  useEffect(() => {
    const controller = new AbortController();
    client
      .getAuthStatus({ signal: controller.signal })
      .then((status) => {
        setState(
          status.authenticated ? { kind: "open", status } : { kind: "locked" },
        );
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // A 401 or 429 on the status check means "needs pairing", not "server down": showing the
        // pairing screen once avoids a retry loop against a rate limit.
        const needsPairing = error instanceof ApiError && (error.status === 401 || error.status === 429);
        setState(needsPairing ? { kind: "locked" } : { kind: "unreachable" });
      });
    return () => {
      controller.abort();
    };
  }, [client, attempt]);

  if (state.kind === "checking") {
    return <p className="muted">Connecting…</p>;
  }
  if (state.kind === "unreachable") {
    return (
      <main className="pairing">
        <p role="alert">The server could not be reached.</p>
        <button
          type="button"
          className="button"
          onClick={() => {
            setState({ kind: "checking" });
            setAttempt((value) => value + 1);
          }}
        >
          Try again
        </button>
      </main>
    );
  }
  if (state.kind === "locked") {
    return (
      <ApiProvider client={guarded}>
        <PairingScreen
          onPaired={() => {
            setState({ kind: "checking" });
            setAttempt((value) => value + 1);
          }}
        />
      </ApiProvider>
    );
  }
  return (
    <AuthContext value={state.status}>
      <ApiProvider client={guarded}>{children}</ApiProvider>
    </AuthContext>
  );
}
