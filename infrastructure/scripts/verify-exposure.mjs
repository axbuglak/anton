// Checks from one machine which ports of an Anton host answer (PRD P10-04, docs/remote-access.md).
//
//   node infrastructure/scripts/verify-exposure.mjs --host <name-or-address> [--out file.json]
//
// Run it twice from a device that is not the Anton host: once on the tailnet (the app port
// must be closed and only the HTTPS front open) and once off the VPN with the tailnet name or the
// public address (nothing may answer). It sends no credentials. The result is written as JSON
// (default storage/exposure/<time>.json; --out must stay inside storage/) and the exit code is 1 when a check fails.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveOutPath, verifyExposure } from "./verify-exposure/probe.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function fail(message) {
  console.error(`verify-exposure: ${message}`);
  process.exit(2);
}

function portOf(text, name) {
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`--${name} must be a port number`);
  return port;
}

const { values } = parseArgs({
  options: {
    host: { type: "string" },
    "app-port": { type: "string" },
    "front-port": { type: "string" },
    "front-scheme": { type: "string" },
    never: { type: "string" },
    out: { type: "string" },
  },
});

if (values.host === undefined || values.host === "") fail("--host is required");
if (values["front-scheme"] !== undefined && !["https", "http"].includes(values["front-scheme"])) {
  fail("--front-scheme must be https or http");
}
const options = {
  host: values.host,
  ...(values["app-port"] === undefined ? {} : { appPort: portOf(values["app-port"], "app-port") }),
  ...(values["front-port"] === undefined
    ? {}
    : { frontPort: portOf(values["front-port"], "front-port") }),
  ...(values["front-scheme"] === undefined ? {} : { frontScheme: values["front-scheme"] }),
  ...(values.never === undefined
    ? {}
    : { neverPorts: values.never.split(",").map((text) => portOf(text.trim(), "never")) }),
};

if (values.out !== undefined) {
  try {
    resolveOutPath(repositoryRoot, values.out);
  } catch (error) {
    fail(error.message);
  }
}
let result;
try {
  result = await verifyExposure(options);
} catch (error) {
  fail(String(error));
}
const outPath = resolveOutPath(
  repositoryRoot,
  values.out ?? `storage/exposure/${result.checkedAt.replaceAll(":", "-")}.json`,
);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);

for (const row of result.ports) {
  console.log(
    `${row.ok ? "ok  " : "FAIL"} port ${row.port} ${row.state} (expected ${row.expected}): ${row.role}`,
  );
}
for (const check of result.front.checks) {
  console.log(`${check.ok ? "ok  " : "FAIL"} ${check.name}: ${String(check.observed)}`);
}
console.log(`${result.ok ? "PASS" : "FAIL"}: result written to ${outPath}`);
process.exit(result.ok ? 0 : 1);
