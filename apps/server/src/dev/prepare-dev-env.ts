import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATABASE_PATH_VARIABLE = "ANTON_DATABASE_PATH";
const TEMP_DIRECTORY_PREFIX = "anton-dev-";
const TEMP_DATABASE_FILE = "anton-dev.sqlite";

export const DEV_BANNER = "DEV ONLY: scripted fake model, not for use with real data";
export const REFUSED_IN_PRODUCTION =
  "The fake model server is for development only and refuses to start with NODE_ENV=production.";

/** Thrown with a fixed message: it names no value from the environment. */
export class DevOnlyError extends Error {
  constructor() {
    super(REFUSED_IN_PRODUCTION);
    this.name = "DevOnlyError";
  }
}

/**
 * Returns the environment the dev server loads its config from. It refuses production, and it
 * points the database at a fresh temp file unless the caller chose a path, so real data is
 * never touched by default.
 */
export function prepareDevEnv(
  env: NodeJS.ProcessEnv,
  createTempDirectory: () => string = () => mkdtempSync(join(tmpdir(), TEMP_DIRECTORY_PREFIX)),
): NodeJS.ProcessEnv {
  if (env["NODE_ENV"] === "production") {
    throw new DevOnlyError();
  }
  if (env[DATABASE_PATH_VARIABLE]?.trim()) {
    return env;
  }
  return { ...env, [DATABASE_PATH_VARIABLE]: join(createTempDirectory(), TEMP_DATABASE_FILE) };
}
