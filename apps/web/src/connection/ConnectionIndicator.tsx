import type { ConnectionStatus } from "./connection-monitor.js";

function describe(status: ConnectionStatus): string {
  if (status.state === "connecting") return "Connecting…";
  if (status.state === "connected") return "Connected";
  if (status.reason === "unreachable") return "Backend unreachable";
  if (status.reason === "forbidden")
    return "Access refused. Open the app through http://localhost or http://127.0.0.1.";
  return "Connection error";
}

// The dot is decoration: the text carries the meaning, so colour is never the only signal.
export function ConnectionIndicator({ status }: { readonly status: ConnectionStatus }) {
  return (
    <div className="connection" role="status" aria-live="polite" data-state={status.state}>
      <span className="connection__dot" aria-hidden="true" />
      <span>{describe(status)}</span>
    </div>
  );
}
