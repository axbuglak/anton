// Repeatable host benchmark (PRD P10-05, spec 14.4 and 18.4). It writes one JSON result that is
// comparable between the Mac and each hardware candidate.
//
//   pnpm bench:host [--out result.json] [--notes 500] [--conversations 50] [--burst 200]
//                   [--conversations-per-day 20] [--smoke]
//   node infrastructure/scripts/benchmark-host.mjs --compare a.json b.json
//
// Needs a build first (`pnpm exec tsc -b tsconfig.build.json`). It spawns the built server on a
// free loopback port with a temp database and a minimal environment, and generates its own
// vault. It never reads a real vault or database, never calls the gateway (first-token latency is
// recorded as not measured here), and writes no hostname, user name, address, path or env value.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  failureCode,
  killTracked,
  killTrackedNow,
  writeResultFile,
} from "./benchmark-host/safety.mjs";
import { renderComparison } from "./benchmark-host/compare.mjs";
import {
  DEFAULT_CONVERSATIONS_PER_DAY,
  measureDatabase,
  measureIndexing,
  measureServer,
} from "./benchmark-host/measure.mjs";
import {
  OPTIONAL_WORKLOADS,
  RESULT_KIND,
  SCHEMA_VERSION,
  validateResult,
} from "./benchmark-host/schema.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BYTES_PER_MB = 1024 * 1024;
const DEFAULTS = { notes: 500, conversations: 50, burst: 200, repeats: 20 };
const LARGE = { notes: 5000, conversations: 500, burst: 1000, repeats: 100 };
const SMOKE = { notes: 20, conversations: 5, burst: 20, repeats: 2 };

const OPTIONAL_CHECKLIST = {
  localEmbeddings:
    "P4-11 is a measure-first decision. Run it on the candidate with a real vault copy: embedding throughput (notes per minute), RAM while embedding, and whether search quality justifies it.",
  localStt:
    "P8-03 needs the user's voice samples. Run a local speech model on German, English and Russian clips: real-time factor, peak RAM, and whether the host stays responsive.",
  ocr: "Not built yet. Run an OCR tool over ten representative scans when attachments exist: seconds per page and peak RAM.",
};

export function hostInfo() {
  return {
    platform: os.platform(),
    osRelease: os.release(),
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemoryMb: Math.round(os.totalmem() / BYTES_PER_MB),
    nodeVersion: process.version,
  };
}

function fail(message) {
  console.error(`benchmark-host: ${message}`);
  process.exit(2);
}

function positive(values, name, fallback) {
  const raw = values[name];
  if (raw === undefined) return fallback;
  const number = Number(raw);
  if (!Number.isInteger(number) || number < 1) fail(`--${name} must be a positive integer`);
  return number;
}

function compareMode(files) {
  if (files.length < 2) fail("--compare needs at least two result files");
  const inputs = files.map((file, index) => {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      fail(`file ${index + 1} is not readable JSON`);
    }
    return { label: String.fromCharCode(65 + index), result: parsed };
  });
  try {
    console.log(renderComparison(inputs));
  } catch (error) {
    fail(error.message);
  }
}

async function firstToken() {
  if (process.env.ANTON_LIVE_TESTS !== "1") {
    return {
      status: "not_measured",
      reason:
        "dominated by the model gateway, not the host; the script never calls it unless ANTON_LIVE_TESTS=1",
    };
  }
  // Pending on purpose: the live path would need the provider CLI conventions and the user's
  // gateway key. Time one `pnpm provider:ask` by hand (docs/live-checks.md) and note it.
  return {
    status: "not_measured",
    reason: "live timing is not automated yet; time one `pnpm provider:ask` run by hand",
  };
}

async function attempt(names, run) {
  try {
    return await run();
  } catch (error) {
    // A closed code only: raw error text can hold a path or a user name.
    const reason = failureCode(error);
    return Object.fromEntries(names.map((name) => [name, { status: "failed", reason }]));
  }
}

async function main() {
  // pnpm forwards the `--` of `pnpm bench:host -- --compare ...` to the script; drop it.
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const { values, positionals } = parseArgs({
    args,
    options: {
      out: { type: "string" },
      notes: { type: "string" },
      conversations: { type: "string" },
      burst: { type: "string" },
      "conversations-per-day": { type: "string" },
      large: { type: "boolean" },
      smoke: { type: "boolean" },
      force: { type: "boolean" },
      compare: { type: "boolean" },
    },
    allowPositionals: true,
  });
  if (values.compare) return compareMode(positionals);

  const preset = values.smoke ? SMOKE : values.large ? LARGE : DEFAULTS;
  const sizes = {
    notes: positive(values, "notes", preset.notes),
    conversations: positive(values, "conversations", preset.conversations),
    burst: positive(values, "burst", preset.burst),
    repeats: preset.repeats,
  };
  const conversationsPerDay = positive(
    values,
    "conversations-per-day",
    DEFAULT_CONVERSATIONS_PER_DAY,
  );
  if (!existsSync(join(repositoryRoot, "apps/server/dist/main.js"))) {
    fail("apps/server/dist/main.js is missing: run `pnpm exec tsc -b tsconfig.build.json` first");
  }

  const directory = mkdtempSync(join(os.tmpdir(), "anton-bench-host-"));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  // Children first, then the temp directory they use. The exit hook covers an uncaught failure.
  process.on("exit", () => {
    killTrackedNow();
    cleanup();
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      void killTracked().then(() => {
        cleanup();
        process.exit(130);
      });
    });
  }
  try {
    const server = await attempt(["startup", "memory", "restart"], () =>
      measureServer({ repositoryRoot, directory, burstRequests: sizes.burst }),
    );
    const indexing = await attempt(["indexing", "search"], () =>
      measureIndexing({
        repositoryRoot,
        directory,
        noteCount: sizes.notes,
        queryRepeats: sizes.repeats,
      }),
    );
    const database = await attempt(["sqlite", "disk"], () =>
      measureDatabase({
        repositoryRoot,
        directory,
        conversations: sizes.conversations,
        conversationsPerDay,
      }),
    );
    const result = {
      kind: RESULT_KIND,
      schemaVersion: SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      smokeRun: values.smoke === true,
      host: hostInfo(),
      sizes: { ...sizes, conversationsPerDay },
      measurements: {
        ...server,
        ...indexing,
        ...database,
        firstToken: await firstToken(),
        optionalWorkloads: {
          status: "not_measured",
          reason: "heavy optional workloads are measured separately by hand",
          workloads: Object.fromEntries(
            OPTIONAL_WORKLOADS.map((name) => [
              name,
              { status: "not_measured", checklist: OPTIONAL_CHECKLIST[name] },
            ]),
          ),
        },
      },
    };
    const check = validateResult(result);
    if (!check.ok) fail(`internal error, the result is invalid: ${check.errors.join("; ")}`);
    const text = `${JSON.stringify(result, null, 2)}\n`;
    if (values.out === undefined) {
      process.stdout.write(text);
    } else {
      const target = resolve(values.out);
      mkdirSync(dirname(target), { recursive: true });
      try {
        writeResultFile(target, text, values.force === true);
      } catch (error) {
        fail(error.message.startsWith("--out") ? error.message : "--out could not be written");
      }
      console.error("benchmark-host: result written");
    }
  } finally {
    cleanup();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
