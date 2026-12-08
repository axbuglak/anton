import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";
import { LIVE_NOT_RUN_NOTICE, parseLiveFlag } from "./infrastructure/scripts/live-flag.mjs";
import { workspaceSourceAliases } from "./vitest.config.ts";

const LIVE_TEST_TIMEOUT_MS = 180_000;
const ENV_FILE = new URL("./.env", import.meta.url);

// The live tests read the gateway settings from the same .env as `pnpm dev`.
// loadEnvFile never overrides variables that are already set in the environment.
if (existsSync(ENV_FILE)) {
  process.loadEnvFile(ENV_FILE);
}

// Throws for a value like "true", so a requested run cannot end green with every test skipped.
// A skipped run says so, so a green result is not mistaken for a live pass.
// The helper is plain .mjs (it is shared with the unit test run), so its types are unknown here.
// eslint-disable-next-line @typescript-eslint/no-unsafe-call -- parseLiveFlag returns "run" | "skip"
if (parseLiveFlag(process.env["ANTON_LIVE_TESTS"]) === "skip") {
  console.error(LIVE_NOT_RUN_NOTICE);
}

export default defineConfig({
  resolve: { alias: workspaceSourceAliases },
  test: {
    include: ["{apps,packages,integrations}/*/src/**/*.live.test.ts"],
    // Real requests share one gateway key and rate limit, so files run one at a time.
    fileParallelism: false,
    testTimeout: LIVE_TEST_TIMEOUT_MS,
    hookTimeout: LIVE_TEST_TIMEOUT_MS,
    // The live files skip themselves unless ANTON_LIVE_TESTS=1, and may not exist yet.
    passWithNoTests: true,
  },
});
