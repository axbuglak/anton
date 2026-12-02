const DEFAULT_PORT = 3000;
const DEFAULT_HOST = "127.0.0.1";
const MIN_PORT = 1;
const MAX_PORT = 65_535;
const WHOLE_NUMBER = /^\d+$/;

// Mirrors the server config (apps/server/src/config/load-config.ts): loopback only until
// authentication exists. The proxy must not forward the browser's requests anywhere else.
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);

export type ProxyEnv = Readonly<Record<string, string | undefined>>;

// Names only: the offending value is never echoed.
function invalid(name: string, requirement: string): Error {
  return new Error(`${name} ${requirement}`);
}

function readPort(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (value === "") return DEFAULT_PORT;
  const port = WHOLE_NUMBER.test(value) ? Number(value) : Number.NaN;
  if (!(port >= MIN_PORT && port <= MAX_PORT)) {
    throw invalid(
      "ANTON_PORT",
      `must be a whole number from ${String(MIN_PORT)} to ${String(MAX_PORT)}`,
    );
  }
  return port;
}

function readHost(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (value === "") return DEFAULT_HOST;
  if (!LOOPBACK_HOSTS.has(value)) {
    throw invalid("ANTON_HOST", "must be 127.0.0.1, ::1 or localhost");
  }
  return value === "::1" ? "[::1]" : value;
}

/** Where the dev proxy forwards `/api/`: the backend address from ANTON_HOST and ANTON_PORT. */
export function resolveDevProxyTarget(env: ProxyEnv): string {
  return `http://${readHost(env["ANTON_HOST"])}:${String(readPort(env["ANTON_PORT"]))}`;
}
