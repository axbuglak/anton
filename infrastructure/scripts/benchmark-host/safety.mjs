// Process, output and failure-reason safety for the host benchmark (P10-05).
import { lstatSync, writeFileSync } from "node:fs";
import { clearTimeout, setTimeout } from "node:timers";

export const FAILURE_CODES = [
  "module_missing",
  "spawn_failed",
  "timeout",
  "database_error",
  "unknown",
];
const KILL_GRACE_MS = 2_000;

/** Spawned servers still alive. Module level on purpose: signal and exit hooks must reach them. */
const liveChildren = new Set();

export function trackChild(child) {
  liveChildren.add(child);
  child.once("exit", () => liveChildren.delete(child));
  return child;
}

export function liveChildCount() {
  return liveChildren.size;
}

/** SIGKILL at once, synchronous: usable inside a process 'exit' hook. */
export function killTrackedNow() {
  for (const child of liveChildren) child.kill("SIGKILL");
  liveChildren.clear();
}

/** SIGTERM, then SIGKILL after a short wait. Resolves when none is left. */
export function killTracked(graceMs = KILL_GRACE_MS) {
  const children = [...liveChildren];
  return Promise.all(
    children.map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          child.kill("SIGTERM");
        }),
    ),
  ).then(() => undefined);
}

/** Maps any error to a closed code. The message is never kept: it can hold a path or a user name. */
export function failureCode(error) {
  const code = error?.code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT") return "module_missing";
  if (typeof code === "string" && code.startsWith("ERR_SQLITE")) return "database_error";
  if (error?.name === "DatabaseError") return "database_error";
  if (error?.benchCode !== undefined && FAILURE_CODES.includes(error.benchCode)) {
    return error.benchCode;
  }
  return "unknown";
}

export function benchError(benchCode) {
  return Object.assign(new Error(benchCode), { benchCode });
}

/** Removes terminal control characters (escape sequences, C0, DEL, C1) from text for printing. */
export function stripControl(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** Writes `text` to `target` without overwriting (flag wx) unless force, and never through a symlink. */
export function writeResultFile(target, text, force) {
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    stat = undefined;
  }
  if (stat?.isSymbolicLink()) throw new Error("--out must not be a symbolic link");
  if (stat !== undefined && !force) throw new Error("--out exists: pass --force to overwrite");
  writeFileSync(target, text, { flag: force ? "w" : "wx" });
}
