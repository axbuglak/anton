// The checks of verify-exposure (P10-04). Pure of process state: the CLI wires argv and files.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { isAbsolute, relative, resolve } from "node:path";

export const DEFAULT_APP_PORT = 3000;
export const DEFAULT_FRONT_PORT = 443;
// Ports that must never answer: plain http, common dev and alternate http ports, MCP inspector
// and proxy ports, databases. Anton has no worker port and no SQLite server, so any answer here
// is somebody else's service or a mistake. Add your own with --never.
export const DEFAULT_NEVER_PORTS = [80, 3001, 5432, 6274, 6277, 6379, 8000, 8080, 8787, 9000, 9229];
// A database file must never be served. These are the paths a mistaken static mount would expose.
export const DATABASE_PATHS = ["/anton.sqlite", "/data/anton.sqlite", "/storage/anton.sqlite"];
const SQLITE_MAGIC = "SQLite format 3";
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_BODY_BYTES = 2048;

/**
 * "open" when a TCP handshake completes. "refused" is a definite closed port. "filtered" is a
 * timeout: a firewall may be dropping packets, which also hides the port, but it is recorded
 * apart because it proves less than a refusal. Any other failure (no route, DNS) is "error" and
 * never counts as closed.
 */
export function probeTcp(host, port, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (state, detail) => {
      socket.destroy();
      resolve(detail === undefined ? { state } : { state, detail });
    };
    socket.setTimeout(timeoutMs, () => finish("filtered"));
    socket.once("connect", () => finish("open"));
    socket.once("error", (error) =>
      error.code === "ECONNREFUSED" ? finish("refused") : finish("error", error.code ?? "error"),
    );
  });
}

/** One GET with no credentials. Resolves `{ status, head }` (first bytes) or `{ error }`. */
export function getOnce({ scheme, host, port, path, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const client = scheme === "https" ? https : http;
    const request = client.request(
      { host, port, path, method: "GET", agent: false, timeout: timeoutMs },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > MAX_BODY_BYTES) response.destroy();
        });
        const done = () =>
          resolve({
            status: response.statusCode ?? 0,
            head: Buffer.concat(chunks).subarray(0, 64).toString("latin1"),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        response.on("end", done);
        response.on("close", done);
      },
    );
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", (error) => resolve({ error: error.code ?? "error" }));
    request.end();
  });
}

const CLOSED_STATES = ["refused", "filtered"];

function portRow(port, role, expected, probe) {
  const ok = expected === "closed" ? CLOSED_STATES.includes(probe.state) : probe.state === "open";
  return {
    port,
    role,
    expected,
    state: probe.state,
    ...(probe.detail === undefined ? {} : { detail: probe.detail }),
    ok,
  };
}

/** The fixed 401 of the Anton API (ADR-0042). Any other 401 is some other service. */
export function isAntonUnauthorized(answer) {
  if (answer.status !== 401 || typeof answer.body !== "string") return false;
  try {
    const { error } = JSON.parse(answer.body);
    return error?.code === "unauthorized" && error?.message === "Authentication is required.";
  } catch {
    return false;
  }
}

/**
 * Runs every check against `host` and returns the result object. `ok` is true only when the app
 * port and every "never" port are closed, the HTTPS front answers, an unauthenticated request to
 * the API through the front gets 401, and no database path serves a SQLite file.
 */
export async function verifyExposure(options, deps = { probeTcp, getOnce }) {
  const {
    host,
    appPort = DEFAULT_APP_PORT,
    frontPort = DEFAULT_FRONT_PORT,
    frontScheme = "https",
    neverPorts = DEFAULT_NEVER_PORTS,
    now = () => new Date(),
  } = options;
  const never = [...new Set(neverPorts)].filter((port) => port !== appPort && port !== frontPort);

  const rows = [];
  rows.push(
    portRow(
      appPort,
      "app (plain, must be loopback only)",
      "closed",
      await deps.probeTcp(host, appPort),
    ),
  );
  rows.push(portRow(frontPort, "https front", "open", await deps.probeTcp(host, frontPort)));
  for (const port of never) {
    rows.push(portRow(port, "never reachable", "closed", await deps.probeTcp(host, port)));
  }

  const front = { scheme: frontScheme, port: frontPort, checks: [] };
  const frontOpen = rows[1].state === "open";
  const unauthenticated = frontOpen
    ? await deps.getOnce({
        scheme: frontScheme,
        host,
        port: frontPort,
        path: "/api/v1/conversations",
      })
    : { error: "front closed" };
  front.checks.push({
    name: "unauthenticated API request gets Anton's fixed 401 body",
    expected: "401 with code unauthorized",
    observed: unauthenticated.status ?? unauthenticated.error,
    ok: isAntonUnauthorized(unauthenticated),
  });
  for (const path of DATABASE_PATHS) {
    const answer = frontOpen
      ? await deps.getOnce({ scheme: frontScheme, host, port: frontPort, path })
      : { error: "front closed" };
    // Only a SQLite header is a leak. An error answer (no front) fails the front check above.
    const leaked = typeof answer.head === "string" && answer.head.startsWith(SQLITE_MAGIC);
    front.checks.push({
      name: `database file is not served at ${path}`,
      expected: "not a SQLite file",
      observed: leaked ? "SQLite file" : (answer.status ?? answer.error),
      ok: !leaked && frontOpen,
    });
  }

  const ok = rows.every((row) => row.ok) && front.checks.every((check) => check.ok);
  return { host, checkedAt: now().toISOString(), ok, ports: rows, front };
}

/** Result files go only under <repo>/storage (gitignored). Absolute and `..` escapes are refused. */
export function resolveOutPath(repositoryRoot, requested) {
  const storage = resolve(repositoryRoot, "storage");
  if (isAbsolute(requested)) throw new Error("--out must be a relative path inside storage/");
  const target = resolve(repositoryRoot, requested);
  const inside = relative(storage, target);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error("--out must be a relative path inside storage/");
  }
  return target;
}
