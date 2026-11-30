// Probes the IBM gateway to find out what it speaks (PRD P1-03). Run from your own shell:
//
//   node --env-file=.env infrastructure/scripts/probe-gateway.mjs
//
// The key is read from IBM_GATEWAY_API_KEY and is never printed or written. Results go to
// storage/gateway-probe/<time>/ (gitignored), already redacted. Guide: docs/gateway-probe.md.
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertSafeBaseUrl } from "./probe-gateway/analyze.mjs";
import { runProbe } from "./probe-gateway/run-probe.mjs";

// The base URL the user gave for the gateway. Everything after it is discovered, not assumed.
const KNOWN_BASE_URL = "https://api.servicesessentials.ibm.com/";
const DEFAULT_TIMEOUT_MS = 60_000;

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function fail(message) {
  console.error(`probe-gateway: ${message}`);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    out: { type: "string" },
    "timeout-ms": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(
    [
      "Usage: node --env-file=.env infrastructure/scripts/probe-gateway.mjs [options]",
      "",
      "  --model <id>        Model ID to test. Default: IBM_GATEWAY_MODEL, else the Sonnet entry",
      "                      from the gateway's own model list.",
      "  --out <directory>   Output directory. Default: storage/gateway-probe/<time>",
      "  --timeout-ms <n>    Per-request timeout. Default: IBM_GATEWAY_TIMEOUT_MS or 60000.",
      "",
      "Environment: IBM_GATEWAY_API_KEY (required), IBM_GATEWAY_BASE_URL, IBM_GATEWAY_MODEL.",
    ].join("\n"),
  );
  process.exit(0);
}

const apiKey = process.env.IBM_GATEWAY_API_KEY;
if (!apiKey) {
  fail("IBM_GATEWAY_API_KEY is not set. Put it in .env and run with `node --env-file=.env ...`.");
}

// `||`, not `??`: an empty `IBM_GATEWAY_TIMEOUT_MS=` line in .env must fall back to the default.
const timeoutMs = Number(
  values["timeout-ms"] || process.env.IBM_GATEWAY_TIMEOUT_MS || DEFAULT_TIMEOUT_MS,
);
if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
  fail("The timeout must be a positive whole number of milliseconds.");
}

let baseUrl;
try {
  baseUrl = assertSafeBaseUrl(process.env.IBM_GATEWAY_BASE_URL || KNOWN_BASE_URL);
} catch (error) {
  fail(error.message);
}

const startedAt = new Date();
const outputDirectory = resolve(
  values.out ??
    resolve(repositoryRoot, "storage/gateway-probe", startedAt.toISOString().replace(/[:.]/g, "-")),
);

console.log(`Probing ${baseUrl.href} (timeout ${timeoutMs} ms per request).`);
console.log("Requests are small, but the text, tool and image stages use real model calls.");

const result = await runProbe({
  baseUrl,
  apiKey,
  model: values.model || process.env.IBM_GATEWAY_MODEL,
  timeoutMs,
  outputDirectory,
  now: () => startedAt,
});

console.log("");
console.log(result.markdown);
console.log(`Saved to ${relative(process.cwd(), result.directory) || result.directory}`);
console.log("Review the files before sharing them. Never commit them as they are.");
